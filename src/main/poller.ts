import { existsSync, readFileSync, statSync } from "node:fs";

import type { AuthState, PlanInfo, UsageSnapshot, UsageSource, UsageWindow, WindowKind } from "../shared/types";
import { type ClaudeCredentials, hasRequiredScope, needsRefresh, readCredentials } from "./credentials";
import { type NormalizedUsage, normalizeStatuslinePayload, normalizeUsageResponse, toEpochMs } from "./normalize";
import { credentialCandidates, snapshotPath } from "./paths";
import { OAuthError, fetchProfile, fetchUsage, persistRotatedCredentials, refreshAccessToken } from "./oauth";
import { MIN_REFRESH_MINUTES, type Store } from "./store";

/**
 * Owns the current `UsageSnapshot`, schedules refreshes, and merges the two data sources.
 *
 * The poller keeps each source's last result separately and derives the displayed snapshot from
 * the precedence ladder: fresh OAuth > cached OAuth > statusline > unknown. Nothing here throws
 * at the UI; failures degrade `stale` / `throttled` / `lastError` instead.
 */

/** Data older than this renders as stale. */
const STALE_AFTER_MS = 30 * 60_000;

/** 429 backoff ladder in minutes; the last entry repeats. */
const BACKOFF_MINUTES = [15, 30, 30, 60];

/** Poll this long after a window's reset so the server has rolled it over. */
const RESET_GRACE_MS = 60_000;

/** Never schedule a poll sooner than this, whatever the reset times say. */
const MIN_DELAY_MS = 60_000;

/** The plan badge rarely changes; do not spend a profile request on every poll. */
const PROFILE_REFRESH_MS = 60 * 60_000;

/**
 * A statusline reading younger than this is trusted and the usage endpoint is not called. Claude
 * Code rewrites it on every render, so it is only this old when no session is active.
 */
const STATUSLINE_FRESH_MS = 15 * 60_000;

/** Ceiling on a server-requested wait, so a bogus `Retry-After` cannot park the widget for days. */
const MAX_RETRY_AFTER_MS = 6 * 3_600_000;

export interface DelayInput {
  now: number;
  throttled: boolean;
  backoffIndex: number;
  /** `Retry-After` from the last 429, in ms. Only consulted while throttled. */
  retryAfterMs?: number | null;
  intervalMinutes: number;
  /** `resetsAt` of every displayed window, epoch ms. */
  resets: ReadonlyArray<number | null>;
}

/**
 * Delay until the next poll.
 *
 * Normally the configured interval, but pulled forward to just after the earliest upcoming window
 * reset so a rolled-over window does not keep showing its old percentage for a whole interval. That
 * adds at most one request per reset. Under 429 backoff the ladder wins over resets, and a longer
 * server-requested `Retry-After` wins over the ladder (capped at `MAX_RETRY_AFTER_MS`).
 */
export function nextDelayMs(input: DelayInput): number {
  if (input.throttled) {
    const minutes = BACKOFF_MINUTES[Math.min(input.backoffIndex, BACKOFF_MINUTES.length - 1)] ?? 30;
    const ladder = minutes * 60_000;
    const requested = input.retryAfterMs ?? 0;
    // One extra second so the poll lands just after the hold, not on its boundary.
    return Math.max(ladder, Math.min(requested > 0 ? requested + 1_000 : 0, MAX_RETRY_AFTER_MS));
  }
  const interval = Math.max(MIN_REFRESH_MINUTES, input.intervalMinutes) * 60_000;
  const upcoming = input.resets
    .filter((at): at is number => at !== null && at > input.now)
    .map((at) => at - input.now + RESET_GRACE_MS);
  const soonest = Math.min(interval, ...upcoming);
  return Math.max(MIN_DELAY_MS, soonest);
}

export interface SourceReading {
  usage: NormalizedUsage;
  /** Epoch ms the reading was produced. */
  at: number;
}

/** True when the statusline reading is recent enough to stand in for a network poll. */
export function isStatuslineFresh(reading: SourceReading | null, now: number): boolean {
  return reading !== null && now - reading.at >= 0 && now - reading.at < STATUSLINE_FRESH_MS;
}

/**
 * Choose what to display. The statusline is the primary source; the usage endpoint is the
 * fallback. Whichever reading is newer wins, and a tie goes to the statusline. An endpoint reading
 * that is displayed while its last poll failed is reported as cached.
 */
export function pickReading(
  oauth: SourceReading | null,
  statusline: SourceReading | null,
  oauthFailing: boolean,
): { source: UsageSource; reading: SourceReading | null } {
  if (oauth !== null && (statusline === null || oauth.at > statusline.at)) {
    return { source: oauthFailing ? "oauth-cached" : "oauth", reading: oauth };
  }
  if (statusline !== null) return { source: "statusline", reading: statusline };
  return { source: "unknown", reading: null };
}

export interface PollerEvents {
  onState: (snapshot: UsageSnapshot) => void;
  onAuth: (auth: AuthState) => void;
  onPlan: (planChanged: boolean) => void;
}

function emptySnapshot(): UsageSnapshot {
  return {
    session: null,
    weekly: null,
    weeklyScoped: null,
    rateLimited: false,
    source: "unknown",
    fetchedAt: null,
    updatedAt: null,
    throttled: false,
    stale: true,
    lastError: null,
    retryAt: null,
  };
}

function toWindow(raw: NormalizedUsage["session"], kind: WindowKind): UsageWindow | null {
  if (!raw) return null;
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

/** Read the snapshot the statusline capture mode wrote. Tolerates a missing or corrupt file. */
export function readStatuslineSnapshot(userData: string): SourceReading | null {
  const path = snapshotPath(userData);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const at = toEpochMs(record["capturedAt"]);
    if (at === null) return null;
    return { usage: normalizeStatuslinePayload(record["payload"] ?? record), at };
  } catch {
    return null;
  }
}

export class Poller {
  private snapshot: UsageSnapshot = emptySnapshot();
  private auth: AuthState = {
    status: "signed-out",
    detail: null,
    credentialsPath: null,
    tokenHost: null,
    refreshed: false,
  };

  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;

  /** A 403 means the token will not start working again this session; stop burning requests. */
  private halted = false;

  private throttled = false;
  private backoffIndex = 0;
  /** Epoch ms when the next poll is due after a 429; `null` when not throttled. */
  private retryAt: number | null = null;
  private retryAfterMs: number | null = null;
  private lastError: string | null = null;

  private oauthReading: SourceReading | null = null;
  private statuslineReading: SourceReading | null = null;

  /** Epoch ms of the last profile request; 0 forces one on the next successful poll. */
  private lastProfileAt = 0;

  constructor(
    private readonly store: Store,
    private readonly userData: string,
    private readonly events: PollerEvents,
  ) {}

  getSnapshot(): UsageSnapshot {
    return this.snapshot;
  }

  getAuth(): AuthState {
    return this.auth;
  }

  start(): void {
    this.stopped = false;
    this.halted = false;
    this.reloadStatusline();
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

  /**
   * Force a poll immediately, bypassing the schedule but never running two at once.
   * Used by the tray "Refresh now" and the panel button.
   */
  async refreshNow(): Promise<UsageSnapshot> {
    await this.refresh("manual");
    this.schedule();
    return this.snapshot;
  }

  /** Re-arm the timer so a changed refresh interval applies now, not after the old one elapses. */
  reschedule(): void {
    if (this.inFlight !== null) return; // the in-flight poll reschedules when it settles
    this.schedule();
  }

  /**
   * Called when the capture mode writes a new file, or when a statusline-driven refresh is
   * requested. Never touches the network and never displaces good OAuth data.
   */
  ingestStatusline(): void {
    this.reloadStatusline();
    this.compose();
  }

  /** Clear cached OAuth data and the backoff ladder; used by "re-check sign-in". */
  reset(): void {
    this.backoffIndex = 0;
    this.retryAfterMs = null;
    this.retryAt = null;
    this.throttled = false;
    this.halted = false;
    this.oauthReading = null;
    this.lastError = null;
    this.lastProfileAt = 0;
    void this.refresh("manual");
  }

  /**
   * The machine woke from sleep or was unlocked, so the displayed data may be hours old. Refresh
   * now unless the endpoint asked us to back off or the login cannot work.
   */
  wake(): void {
    if (this.stopped || this.halted || this.throttled) {
      this.compose();
      return;
    }
    void this.refresh("scheduled");
  }

  /** mtime of the snapshot last parsed, so the 5-second handoff poll is a stat, not a read. */
  private statuslineMtime = -1;

  private reloadStatusline(): void {
    let mtime = 0;
    try {
      mtime = statSync(snapshotPath(this.userData)).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (mtime === this.statuslineMtime) return;
    this.statuslineMtime = mtime;
    this.statuslineReading = readStatuslineSnapshot(this.userData);
  }

  private schedule(): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.halted) {
      this.timer = null;
      return;
    }
    const delay = nextDelayMs({
      now: Date.now(),
      throttled: this.throttled,
      backoffIndex: this.backoffIndex,
      retryAfterMs: this.retryAfterMs,
      intervalMinutes: this.store.get().refreshIntervalMinutes,
      resets: [this.snapshot.session?.resetsAt ?? null, this.snapshot.weekly?.resetsAt ?? null],
    });
    if (this.throttled) {
      this.retryAt = Date.now() + delay;
      this.compose();
    }
    this.timer = setTimeout(() => {
      void this.refresh("scheduled");
    }, delay);
    this.timer.unref?.();
  }

  private refresh(reason: "scheduled" | "manual"): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.poll(reason === "manual").finally(() => {
      this.inFlight = null;
      this.schedule();
    });
    return this.inFlight;
  }

  private async poll(forceNetwork: boolean): Promise<void> {
    const read = readCredentials(credentialCandidates());

    if (!read.ok || read.data === null) {
      const detail =
        read.failure === "missing"
          ? "No .credentials.json found. Run `claude`, sign in, then press Re-check sign-in."
          : `Could not read ${read.path} (${read.failure ?? "unknown error"}). ${read.detail ?? ""}`.trim();
      this.oauthReading = null;
      this.setAuth({ status: read.failure === "malformed" ? "error" : "signed-out", detail, credentialsPath: read.path, tokenHost: null });
      this.fail(detail);
      return;
    }

    const oauth = read.data.claudeAiOauth;

    if (!hasRequiredScope(oauth)) {
      this.oauthReading = null;
      this.setAuth({
        status: "insufficient-scope",
        detail:
          'This token lacks the "user:profile" scope the usage endpoint requires. Sign in with Claude Code itself (not `claude setup-token`) and retry.',
        credentialsPath: read.path,
        tokenHost: null,
      });
      this.fail("Stored token is missing the user:profile scope");
      return;
    }

    // The statusline is the primary source: while Claude Code is feeding it, the usage endpoint
    // (and the token rotation that precedes it) is left alone. A manual refresh always asks.
    this.reloadStatusline();
    if (!forceNetwork && isStatuslineFresh(this.statuslineReading, Date.now())) {
      this.setAuth({ status: "ok", detail: null, credentialsPath: read.path, tokenHost: this.auth.tokenHost });
      this.compose();
      return;
    }

    let active: ClaudeCredentials = read.data;

    if (needsRefresh(oauth)) {
      const rotated = await this.rotate(read.path, read.data);
      if (rotated === null) return;
      active = rotated;
    }

    const accessToken = active.claudeAiOauth.accessToken;
    this.setAuth({ status: "ok", detail: null, credentialsPath: read.path, tokenHost: this.auth.tokenHost });

    try {
      const usage = normalizeUsageResponse(await fetchUsage(accessToken));
      const now = Date.now();
      this.oauthReading = { usage, at: now };
      this.throttled = false;
      this.backoffIndex = 0;
      this.retryAfterMs = null;
      this.retryAt = null;
      this.lastError = null;
      this.compose();
      if (now - this.lastProfileAt >= PROFILE_REFRESH_MS) {
        this.lastProfileAt = now;
        void this.refreshProfile(accessToken, read.data);
      }
    } catch (error) {
      this.handleRequestFailure(error, read.path);
    }
  }

  /**
   * Rotate the access token and persist it. Refresh tokens are single-use, so a failure here is
   * reported and the previous snapshot is served rather than retried in a loop.
   */
  private async rotate(path: string, existing: ClaudeCredentials): Promise<ClaudeCredentials | null> {
    try {
      const { host, response } = await refreshAccessToken(existing.claudeAiOauth, this.store.get().tokenHost);
      const merged = persistRotatedCredentials(path, existing, response);
      this.store.update({ tokenHost: host });
      this.setAuth({ status: "ok", detail: null, credentialsPath: path, tokenHost: host, refreshed: true });
      return merged;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const kind = error instanceof OAuthError ? error.kind : "refresh-failed";
      if (kind === "unauthorized") {
        this.oauthReading = null;
        this.setAuth({ status: "signed-out", detail: `Token refresh rejected. ${message}`, credentialsPath: path, tokenHost: this.auth.tokenHost });
      } else if (kind === "forbidden") {
        this.oauthReading = null;
        this.halted = true;
        this.setAuth({
          status: "insufficient-scope",
          detail: `Token refresh was refused: this login cannot read usage. Sign in with Claude Code itself.`,
          credentialsPath: path,
          tokenHost: this.auth.tokenHost,
        });
      } else {
        this.setAuth({ status: "error", detail: `Token refresh failed: ${message}`, credentialsPath: path, tokenHost: this.auth.tokenHost });
      }
      this.fail(message);
      return null;
    }
  }

  private handleRequestFailure(error: unknown, credentialsPath: string): void {
    const message = error instanceof Error ? error.message : String(error);
    const kind = error instanceof OAuthError ? error.kind : "network";

    if (kind === "throttled") {
      this.throttled = true;
      this.backoffIndex = Math.min(this.backoffIndex + 1, BACKOFF_MINUTES.length - 1);
      this.retryAfterMs = error instanceof OAuthError ? error.retryAfterMs : null;
    } else if (kind === "forbidden") {
      // Stop polling entirely until relaunch; retrying cannot change the answer.
      this.halted = true;
      this.oauthReading = null;
      this.setAuth({
        status: "insufficient-scope",
        detail: "This login is not allowed to read usage. Sign in with Claude Code itself, then restart the widget.",
        credentialsPath,
        tokenHost: this.auth.tokenHost,
      });
    } else if (kind === "unauthorized") {
      this.oauthReading = null;
      this.setAuth({
        status: "signed-out",
        detail: "The stored login is no longer valid. Sign in again with Claude Code, then press Re-check sign-in.",
        credentialsPath,
        tokenHost: this.auth.tokenHost,
      });
    }

    this.fail(message);
  }

  /** Record an error and recompose, so the UI can show the last good data plus the reason. */
  private fail(message: string): void {
    this.lastError = message;
    this.compose();
  }

  /**
   * Walk the precedence ladder and publish. This is the only place a `UsageSnapshot` is built.
   */
  private compose(): void {
    const now = Date.now();
    const { source, reading } = pickReading(this.oauthReading, this.statuslineReading, this.lastError !== null);
    // A 429 or error from the endpoint is not news while fresh statusline data is on screen.
    const showingStatusline = source === "statusline" && isStatuslineFresh(reading, now);

    const next: UsageSnapshot = {
      session: reading ? toWindow(reading.usage.session, "session") : null,
      weekly: reading ? toWindow(reading.usage.weekly, "weekly") : null,
      weeklyScoped: reading ? toWindow(reading.usage.weeklyScoped, "weekly") : null,
      rateLimited: reading?.usage.rateLimited ?? false,
      source,
      fetchedAt: this.oauthReading?.at ?? null,
      updatedAt: reading?.at ?? null,
      throttled: this.throttled && !showingStatusline,
      stale: reading === null ? true : now - reading.at > STALE_AFTER_MS,
      lastError: showingStatusline ? null : this.lastError,
      retryAt: this.throttled && !showingStatusline ? this.retryAt : null,
    };

    const changed =
      next.source !== this.snapshot.source ||
      next.retryAt !== this.snapshot.retryAt ||
      next.stale !== this.snapshot.stale ||
      next.throttled !== this.snapshot.throttled ||
      next.lastError !== this.snapshot.lastError ||
      windowSignature(next) !== windowSignature(this.snapshot);
    if (!changed) return;

    this.snapshot = next;
    this.events.onState(next);
  }

  /**
   * Fetch the plan details, filling gaps from the credential file.
   *
   * `/api/oauth/profile` does not report a subscription type on every account, but the credential
   * file always has one, so it is the better source for the badge. The credential `rateLimitTier`
   * is a last-resort fallback only: it goes stale after a plan upgrade, whereas the profile
   * endpoint is authoritative whenever it answers at all.
   */
  private async refreshProfile(accessToken: string, credentials: ClaudeCredentials): Promise<void> {
    const oauth = credentials.claudeAiOauth;
    const fetched = await fetchProfile(accessToken);

    const plan: PlanInfo = {
      ...fetched,
      subscription: fetched.subscription ?? (typeof oauth.subscriptionType === "string" ? oauth.subscriptionType : null),
      tier: fetched.tier ?? (typeof oauth.rateLimitTier === "string" ? oauth.rateLimitTier : null),
    };

    if (JSON.stringify(this.store.get().lastProfile) === JSON.stringify(plan)) return;
    this.store.update({ lastProfile: plan });
    this.events.onPlan(true);
  }

  private setAuth(patch: Partial<AuthState>): void {
    const next: AuthState = { ...this.auth, ...patch };
    if (
      next.status === this.auth.status &&
      next.detail === this.auth.detail &&
      next.credentialsPath === this.auth.credentialsPath &&
      next.tokenHost === this.auth.tokenHost &&
      next.refreshed === this.auth.refreshed
    ) {
      return;
    }
    this.auth = next;
    this.events.onAuth(next);
  }
}

function windowSignature(snapshot: UsageSnapshot): string {
  const describe = (win: UsageWindow | null): string =>
    win === null ? "-" : `${win.percentUsed}|${win.resetsAt}|${win.severity}|${win.active}|${win.scoped}|${win.rawKind}`;
  return `${describe(snapshot.session)}#${describe(snapshot.weekly)}#${describe(snapshot.weeklyScoped)}#${snapshot.rateLimited}`;
}
