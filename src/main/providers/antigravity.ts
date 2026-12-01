import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";

import type { ProviderPool, ProviderState, UsageSnapshot } from "../../shared/types";
import { normalizeAntigravityQuota, worstAntigravityWindows } from "../normalize";
import { nextDelayMs } from "../poller";
import { antigravityDiscoveryDirs, antigravityInstallRoots } from "../paths";
import type { Store } from "../store";
import { parseHubDiscovery, selectLiveHub, type HubCandidate } from "./discovery";
import { emptyProviderState, PROVIDER_LABELS } from "./shared";
import type { ProviderAdapter, ProviderEvents } from "./types";

/**
 * Antigravity quota comes from the language server the IDE already runs. The discovery file names a
 * live pid and two loopback ports; the quota call is Connect-RPC with a CSRF header. When the IDE is
 * closed there is nothing to read, so the section reports "not running" and keeps the last in-memory
 * reading marked stale.
 */

const STALE_AFTER_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 3_000;
const BACKOFF_MINUTES = [15, 30, 30, 60];
const QUOTA_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";

const QUOTA_BODY = {
  metadata: { ideName: "antigravity", extensionName: "antigravity", ideVersion: "unknown", locale: "en" },
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function collectCandidates(): HubCandidate[] {
  const out: HubCandidate[] = [];
  for (const dir of antigravityDiscoveryDirs()) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith("hub_") || !name.endsWith(".json")) continue;
      const path = join(dir, name);
      let mtimeMs: number;
      let raw: unknown;
      try {
        mtimeMs = statSync(path).mtimeMs;
        raw = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue; // A half-written discovery file is normal; skip it.
      }
      const discovery = parseHubDiscovery(raw);
      if (discovery !== null) out.push({ path, mtimeMs, discovery });
    }
  }
  return out;
}

function postQuota(port: number, secure: boolean, csrfToken: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(QUOTA_BODY);
    const request = (secure ? httpsRequest : httpRequest)(
      {
        host: "127.0.0.1",
        port,
        path: QUOTA_PATH,
        method: "POST",
        // The IDE's loopback certificate is self-signed; the exception is scoped to 127.0.0.1.
        ...(secure ? { rejectUnauthorized: false } : {}),
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Connect-Protocol-Version": "1",
          "X-Codeium-Csrf-Token": csrfToken,
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error(`Antigravity quota request failed with ${response.statusCode ?? 0}`));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error("Antigravity quota response was not JSON"));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("Antigravity quota request timed out")));
    request.on("error", reject);
    request.write(body);
    request.end();
  });
}

function snapshotFrom(pools: readonly ProviderPool[], rateLimited: boolean, at: number | null, now: number, error: string | null): UsageSnapshot {
  const worst = worstAntigravityWindows(pools);
  return {
    session: worst.session,
    weekly: worst.weekly,
    weeklyScoped: null,
    rateLimited,
    source: at === null ? "unknown" : "local",
    fetchedAt: at,
    updatedAt: at,
    throttled: false,
    stale: at === null ? true : now - at > STALE_AFTER_MS,
    lastError: error,
  };
}

export class AntigravityProvider implements ProviderAdapter {
  readonly id = "antigravity" as const;
  private state: ProviderState = emptyProviderState("antigravity");
  private pools: ProviderPool[] = [];
  private rateLimited = false;
  private updatedAt: number | null = null;
  private lastError: string | null = null;
  private notRunning = false;
  private throttled = false;
  private backoffIndex = 0;
  private detected = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = true;

  constructor(
    private readonly store: Store,
    private readonly events: ProviderEvents,
  ) {}

  detect(): boolean {
    this.detected =
      antigravityDiscoveryDirs().some((dir) => existsSync(dir)) || antigravityInstallRoots().some((root) => existsSync(root));
    return this.detected;
  }

  start(): void {
    this.stopped = false;
    this.notRunning = this.detect();
    this.publish();
    void this.refresh("scheduled");
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async refreshNow(): Promise<void> {
    await this.refresh("manual");
    this.schedule();
  }

  reschedule(): void {
    if (this.inFlight !== null) return;
    this.schedule();
  }

  wake(): void {
    if (this.stopped) return;
    if (this.throttled) {
      this.events.onChange();
      return;
    }
    void this.refresh("scheduled");
  }

  getState(): ProviderState {
    return this.state;
  }

  private schedule(): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    const delay = nextDelayMs({
      now: Date.now(),
      throttled: this.throttled,
      backoffIndex: this.backoffIndex,
      intervalMinutes: this.store.get().refreshIntervalMinutes,
      resets: [this.state.snapshot.session?.resetsAt ?? null, this.state.snapshot.weekly?.resetsAt ?? null],
    });
    this.timer = setTimeout(() => {
      void this.refresh("scheduled");
    }, delay);
    this.timer.unref?.();
  }

  private refresh(_reason: "scheduled" | "manual"): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.poll().finally(() => {
      this.inFlight = null;
      this.publish();
      this.schedule();
    });
    return this.inFlight;
  }

  private async poll(): Promise<void> {
    this.detected = this.detect();
    if (!this.detected) {
      this.notRunning = false;
      this.lastError = null;
      return;
    }

    const live = selectLiveHub(collectCandidates(), isAlive);
    if (live === null || live.discovery.csrfToken === null) {
      this.notRunning = true;
      this.lastError = null;
      this.throttled = false;
      return;
    }

    this.notRunning = false;
    const csrf = live.discovery.csrfToken;
    const ports: Array<{ port: number; secure: boolean }> = [];
    if (live.discovery.httpsPort !== null) ports.push({ port: live.discovery.httpsPort, secure: true });
    if (live.discovery.httpPort !== null) ports.push({ port: live.discovery.httpPort, secure: false });

    let payload: unknown = null;
    for (const candidate of ports) {
      try {
        payload = await postQuota(candidate.port, candidate.secure, csrf);
        break;
      } catch {
        // Try the other transport before reporting a failure.
      }
    }

    if (payload === null) {
      this.fail("Antigravity quota is not readable from the local server");
      return;
    }

    const normalized = normalizeAntigravityQuota(payload);
    if (normalized.pools.length === 0) {
      this.fail("Antigravity returned no quota pools");
      return;
    }

    this.pools = normalized.pools;
    this.rateLimited = normalized.rateLimited;
    this.updatedAt = Date.now();
    this.lastError = null;
    this.throttled = false;
    this.backoffIndex = 0;
  }

  private fail(message: string): void {
    this.lastError = message;
    this.throttled = true;
    this.backoffIndex = Math.min(this.backoffIndex + 1, BACKOFF_MINUTES.length - 1);
  }

  private publish(): void {
    const now = Date.now();
    const previous = this.state;
    const snapshot = snapshotFrom(this.pools, this.rateLimited, this.updatedAt, now, this.lastError);
    const health: ProviderState["health"] = !this.detected
      ? "disabled"
      : this.notRunning
        ? "not-running"
        : this.lastError !== null
          ? "error"
          : "ok";

    const next: ProviderState = {
      id: this.id,
      label: PROVIDER_LABELS.antigravity,
      health,
      statusDetail:
        health === "disabled"
          ? "Antigravity not detected. Install Antigravity to read quota."
          : health === "not-running"
            ? "Open Antigravity to read quota"
            : this.lastError,
      snapshot,
      pools: this.pools,
      planLabel: PROVIDER_LABELS.antigravity,
      account: null,
      sourceLabel: this.updatedAt === null ? "none" : "Antigravity local server",
      tokenHost: null,
    };

    const changed =
      previous.health !== next.health ||
      previous.statusDetail !== next.statusDetail ||
      previous.sourceLabel !== next.sourceLabel ||
      previous.snapshot.stale !== next.snapshot.stale ||
      windowSignature(previous.snapshot) !== windowSignature(next.snapshot) ||
      poolSignature(previous.pools) !== poolSignature(next.pools);
    this.state = next;
    if (changed) this.events.onChange();
  }
}

function windowSignature(snapshot: UsageSnapshot): string {
  const describe = (win: { percentUsed: number | null; resetsAt: number | null } | null): string =>
    win === null ? "-" : `${win.percentUsed}|${win.resetsAt}`;
  return `${describe(snapshot.session)}#${describe(snapshot.weekly)}#${snapshot.rateLimited}`;
}

function poolSignature(pools: readonly ProviderPool[]): string {
  return pools
    .map((pool) => {
      const describe = (win: { percentUsed: number | null; resetsAt: number | null } | null): string =>
        win === null ? "-" : `${win.percentUsed}|${win.resetsAt}`;
      return `${pool.id}:${describe(pool.session)}:${describe(pool.weekly)}`;
    })
    .join(";");
}
