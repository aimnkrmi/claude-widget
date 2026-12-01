import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ProviderState, UsageSnapshot, UsageWindow, WindowKind } from "../../shared/types";
import { normalizeCodexUsage, type RawWindow } from "../normalize";
import { nextDelayMs } from "../poller";
import { codexAuthPath, codexExecutableCandidates, codexSessionsDir } from "../paths";
import type { Store } from "../store";
import { emptyProviderState, emptySnapshot, PROVIDER_LABELS } from "./shared";
import type { ProviderAdapter, ProviderEvents } from "./types";
import { extractCodexAccessToken, findLastCodexRateLimits, newestByMtime } from "./discovery";

/**
 * Codex quota reads, in preference order:
 *
 *  1. the Codex app-server over stdio JSON-RPC (authoritative, live);
 *  2. the newest session transcript, which records the `token_count` rate limits Codex last saw;
 *  3. a read-only `wham/usage` request, only while the stored access token is still valid.
 *
 * Nothing here writes `~/.codex/auth.json`, refreshes a token, or logs a credential.
 */

const STALE_AFTER_MS = 30 * 60_000;
const BACKOFF_MINUTES = [15, 30, 30, 60];
const APP_SERVER_TIMEOUT_MS = 10_000;
const APP_SERVER_IDLE_MS = 5 * 60_000;
const APP_SERVER_UNAVAILABLE_MS = 10 * 60_000;
const SESSION_TAIL_BYTES = 2 * 1024 * 1024;
const SESSION_FILE_LIMIT = 5;
const WHAM_URL = "https://chatgpt.com/backend-api/wham/usage";

interface Reading {
  usage: ReturnType<typeof normalizeCodexUsage>;
  /** Epoch ms the reading was produced. */
  at: number;
  sourceLabel: string;
}

type FailureKind = "signed-out" | "throttled" | "error";

class CodexFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
  ) {
    super(message);
    this.name = "CodexFailure";
  }
}

/* ---------------------------------- app-server client ---------------------------------------- */

interface PendingResponse {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** One lazy long-lived `codex app-server --stdio` child, serialized requests, restart-once policy. */
class AppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private starting: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingResponse>();
  private idleTimer: NodeJS.Timeout | null = null;
  private unavailableUntil = 0;
  private crashes = 0;

  constructor(private readonly log: (message: string) => void) {}

  async readRateLimits(bin: string, shell: boolean): Promise<unknown> {
    await this.ensureStarted(bin, shell);
    return this.request("account/rateLimits/read", null);
  }

  dispose(): void {
    this.clearIdle();
    this.rejectAll(new Error("codex app-server stopped"));
    if (this.child !== null) {
      this.child.removeAllListeners();
      this.child.kill();
      this.child = null;
    }
  }

  private async ensureStarted(bin: string, shell: boolean): Promise<void> {
    if (this.child !== null) return;
    if (Date.now() < this.unavailableUntil) throw new Error("codex app-server unavailable");
    if (this.starting !== null) return this.starting;
    this.starting = this.start(bin, shell).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(bin: string, shell: boolean): Promise<void> {
    const child = spawn(bin, ["app-server", "--stdio"], {
      windowsHide: true,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    // stderr is log output, not protocol; discard it so it never reaches the diagnostic log.
    child.stderr.resume();
    child.on("error", (error) => this.onLost(error));
    child.on("exit", () => this.onLost(new Error("codex app-server exited")));

    try {
      await this.send("initialize", { clientInfo: { name: "claude-usage-widget", version: "1.2.0" } });
    } catch (error) {
      this.onLost(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  private onLost(error: Error): void {
    if (this.child !== null) {
      this.child.removeAllListeners();
      this.child = null;
    }
    this.crashes += 1;
    if (this.crashes >= 2) {
      this.unavailableUntil = Date.now() + APP_SERVER_UNAVAILABLE_MS;
      this.log("codex: app-server disabled after repeated failures");
    }
    this.clearIdle();
    this.rejectAll(error);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line !== "") this.onLine(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return; // app-server interleaves plain log lines with protocol messages.
    }
    if (typeof parsed !== "object" || parsed === null) return;
    const record = parsed as Record<string, unknown>;
    const id = record["id"];
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    this.crashes = 0;
    this.armIdle();
    if (record["error"] !== undefined) {
      pending.reject(new Error("codex app-server returned an error"));
      return;
    }
    pending.resolve(record["result"]);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.child === null) return Promise.reject(new Error("codex app-server not running"));
    return this.send(method, params);
  }

  private send(method: string, params: unknown): Promise<unknown> {
    const child = this.child;
    if (child === null) return Promise.reject(new Error("codex app-server not running"));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex ${method} timed out`));
        this.dispose();
      }, APP_SERVER_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private armIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => this.dispose(), APP_SERVER_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

/* ------------------------------- transcript and network sources ----------------------------- */

function readTail(file: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
    return buffer.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failures; the read result is already decided.
      }
    }
  }
}

function collectSessionFiles(root: string, maxFiles: number): Array<{ path: string; mtimeMs: number }> {
  const out: Array<{ path: string; mtimeMs: number }> = [];
  const stack = [root];
  while (stack.length > 0 && out.length < maxFiles) {
    const dir = stack.pop();
    if (dir === undefined) break;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          out.push({ path, mtimeMs: statSync(path).mtimeMs });
          if (out.length >= maxFiles) break;
        } catch {
          // Skip files that vanish mid-scan.
        }
      }
    }
  }
  return out;
}

function sessionReading(): Reading | null {
  const root = codexSessionsDir();
  if (!existsSync(root)) return null;
  const files = newestByMtime(collectSessionFiles(root, 2000), SESSION_FILE_LIMIT);
  for (const file of files) {
    const tail = readTail(file.path, SESSION_TAIL_BYTES);
    if (tail === null) continue;
    const limits = findLastCodexRateLimits(tail.split("\n"));
    if (limits === null) continue;
    const usage = normalizeCodexUsage(limits);
    if (usage.session === null && usage.weekly === null) continue;
    return { usage, at: file.mtimeMs, sourceLabel: "Codex session log" };
  }
  return null;
}

async function whamReading(now: number): Promise<Reading | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(codexAuthPath(), "utf8"));
  } catch {
    return null;
  }
  const token = extractCodexAccessToken(raw, now);
  if (token === null) {
    const mode = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>)["auth_mode"] : undefined;
    if (mode === "chatgpt") throw new CodexFailure("signed-out", "Run Codex and sign in again");
    return null;
  }

  let response: Response;
  try {
    response = await fetch(WHAM_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        ...(token.accountId === null ? {} : { "ChatGPT-Account-Id": token.accountId }),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(APP_SERVER_TIMEOUT_MS),
    });
  } catch {
    throw new CodexFailure("error", "Codex usage request failed");
  }

  if (response.status === 401) throw new CodexFailure("signed-out", "Run Codex and sign in again");
  if (response.status === 429) throw new CodexFailure("throttled", "Codex usage endpoint rate limited");
  if (!response.ok) throw new CodexFailure("error", `Codex usage request failed with ${response.status}`);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CodexFailure("error", "Codex usage response was not JSON");
  }
  const usage = normalizeCodexUsage(payload);
  if (usage.session === null && usage.weekly === null) return null;
  return { usage, at: now, sourceLabel: "Codex usage API" };
}

/* -------------------------------------- provider -------------------------------------------- */

function toWindow(raw: RawWindow | null, kind: WindowKind): UsageWindow | null {
  if (raw === null) return null;
  return {
    kind,
    percentUsed: raw.percentUsed,
    resetsAt: raw.resetsAt,
    severity: raw.severity,
    active: raw.active,
    scoped: raw.scoped,
    rawKind: raw.rawKind,
  };
}

export class CodexProvider implements ProviderAdapter {
  readonly id = "codex" as const;
  private state: ProviderState = emptyProviderState("codex");
  private reading: Reading | null = null;
  private lastError: string | null = null;
  private failureKind: FailureKind | null = null;
  private throttled = false;
  private backoffIndex = 0;
  private detected = false;
  private detectedAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = true;
  private readonly appServer: AppServerClient;

  constructor(
    private readonly store: Store,
    private readonly events: ProviderEvents,
  ) {
    this.appServer = new AppServerClient((message) => this.events.log(message));
  }

  detect(): boolean {
    const now = Date.now();
    if (now - this.detectedAt < 60_000) return this.detected;
    this.detectedAt = now;
    this.detected = existsSync(codexAuthPath()) || codexExecutableCandidates().length > 0;
    return this.detected;
  }

  start(): void {
    this.stopped = false;
    this.detected = this.detect();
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
    this.appServer.dispose();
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
      this.failureKind = null;
      this.lastError = null;
      return;
    }

    const now = Date.now();
    const failures: string[] = [];

    const appServerReading = await this.readAppServer();
    if (appServerReading !== null) {
      this.succeed(appServerReading);
      return;
    }

    const session = sessionReading();
    if (session !== null) {
      this.succeed(session);
      return;
    }

    try {
      const wham = await whamReading(now);
      if (wham !== null) {
        this.succeed(wham);
        return;
      }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      if (error instanceof CodexFailure) this.failureKind = error.kind;
      if (error instanceof CodexFailure && error.kind === "throttled") {
        this.throttled = true;
        this.backoffIndex = Math.min(this.backoffIndex + 1, BACKOFF_MINUTES.length - 1);
      }
    }

    if (this.failureKind !== "signed-out") this.failureKind = "error";
    this.lastError = failures[0] ?? "Codex quota is not readable yet";
  }

  private async readAppServer(): Promise<Reading | null> {
    const candidates = codexExecutableCandidates();
    const bin = candidates[0];
    if (bin === undefined) return null;
    try {
      const result = await this.appServer.readRateLimits(bin, bin.toLowerCase().endsWith(".cmd"));
      const usage = normalizeCodexUsage(result);
      if (usage.session === null && usage.weekly === null) return null;
      return { usage, at: Date.now(), sourceLabel: "Codex app-server" };
    } catch {
      return null;
    }
  }

  private succeed(reading: Reading): void {
    this.reading = reading;
    this.lastError = null;
    this.failureKind = null;
    this.throttled = false;
    this.backoffIndex = 0;
  }

  private publish(): void {
    const now = Date.now();
    const previous = this.state;
    const snapshot = this.snapshotFor(now);
    const health: ProviderState["health"] = !this.detected
      ? "disabled"
      : this.failureKind === "signed-out"
        ? "signed-out"
        : this.reading === null || this.lastError !== null
          ? "error"
          : "ok";

    const next: ProviderState = {
      id: this.id,
      label: PROVIDER_LABELS.codex,
      health,
      statusDetail:
        health === "disabled"
          ? "Codex not detected. Install Codex or sign in."
          : this.failureKind === "signed-out"
            ? "Run Codex and sign in again"
            : this.lastError,
      snapshot,
      pools: [],
      planLabel: this.reading?.usage.planLabel ?? PROVIDER_LABELS.codex,
      account: null,
      sourceLabel: this.reading?.sourceLabel ?? "none",
      tokenHost: null,
    };

    const changed =
      previous.health !== next.health ||
      previous.statusDetail !== next.statusDetail ||
      previous.planLabel !== next.planLabel ||
      previous.sourceLabel !== next.sourceLabel ||
      windowSignature(previous.snapshot) !== windowSignature(next.snapshot) ||
      previous.snapshot.stale !== next.snapshot.stale;
    this.state = next;
    if (changed) this.events.onChange();
  }

  private snapshotFor(now: number): UsageSnapshot {
    if (this.reading === null) {
      return { ...emptySnapshot(), throttled: this.throttled, lastError: this.lastError };
    }
    return {
      session: toWindow(this.reading.usage.session, "session"),
      weekly: toWindow(this.reading.usage.weekly, "weekly"),
      weeklyScoped: null,
      rateLimited: this.reading.usage.rateLimited,
      source: "local",
      fetchedAt: this.reading.at,
      updatedAt: this.reading.at,
      throttled: this.throttled,
      stale: now - this.reading.at > STALE_AFTER_MS,
      lastError: this.lastError,
    };
  }
}

function windowSignature(snapshot: UsageSnapshot): string {
  const describe = (win: UsageWindow | null): string =>
    win === null ? "-" : `${win.percentUsed}|${win.resetsAt}|${win.severity}`;
  return `${describe(snapshot.session)}#${describe(snapshot.weekly)}#${snapshot.rateLimited}`;
}
