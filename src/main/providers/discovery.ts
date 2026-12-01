/**
 * Pure discovery helpers for the local provider sources.
 *
 * Nothing here touches the network or Electron, so the selection rules - newest live hub file, live
 * JWT, last rate-limit event in a transcript - are unit-testable with synthetic data.
 */

export interface HubDiscovery {
  pid: number;
  httpsPort: number | null;
  httpPort: number | null;
  csrfToken: string | null;
  lsVersion: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPort(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isInteger(num) || num <= 0 || num > 65535) return null;
  return num;
}

/** Parse a `hub_<port>.json` discovery file. Returns `null` when anything essential is unusable. */
export function parseHubDiscovery(raw: unknown): HubDiscovery | null {
  if (!isRecord(raw)) return null;
  const pid = typeof raw["pid"] === "number" ? raw["pid"] : typeof raw["pid"] === "string" ? Number(raw["pid"]) : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const httpsPort = asPort(raw["httpsPort"] ?? raw["https_port"]);
  const httpPort = asPort(raw["httpPort"] ?? raw["http_port"]);
  if (httpsPort === null && httpPort === null) return null;

  const csrfToken =
    typeof raw["csrfToken"] === "string" && raw["csrfToken"].trim() !== ""
      ? raw["csrfToken"]
      : typeof raw["csrf_token"] === "string" && raw["csrf_token"].trim() !== ""
        ? raw["csrf_token"]
        : null;

  return {
    pid,
    httpsPort,
    httpPort,
    csrfToken,
    lsVersion: typeof raw["lsVersion"] === "string" ? raw["lsVersion"] : null,
  };
}

export interface HubCandidate {
  path: string;
  mtimeMs: number;
  discovery: HubDiscovery;
}

/**
 * The newest discovery file whose process is still alive. Old hub files accumulate on disk after
 * every IDE restart, so recency alone is not enough and an expired pid must never be dialled.
 */
export function selectLiveHub(candidates: readonly HubCandidate[], isAlive: (pid: number) => boolean): HubCandidate | null {
  const sorted = [...candidates].sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of sorted) {
    let alive = false;
    try {
      alive = isAlive(candidate.discovery.pid);
    } catch {
      alive = false;
    }
    if (alive) return candidate;
  }
  return null;
}

/** Newest `limit` entries by mtime, used to bound how many session transcripts are opened. */
export function newestByMtime<T extends { mtimeMs: number }>(items: readonly T[], limit: number): T[] {
  return [...items].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function base64UrlToUtf8(segment: string): string | null {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
    const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
    return Buffer.from(padded + pad, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/** A JWT is usable only while its `exp` claim is in the future. Missing or unreadable `exp` is not. */
export function jwtUsable(token: string, now: number): boolean {
  const parts = token.split(".");
  if (parts.length < 2) return false;
  const payload = base64UrlToUtf8(parts[1] ?? "");
  if (payload === null) return false;
  let claims: unknown;
  try {
    claims = JSON.parse(payload);
  } catch {
    return false;
  }
  if (!isRecord(claims)) return false;
  const exp = claims["exp"];
  return typeof exp === "number" && Number.isFinite(exp) && exp * 1000 > now;
}

export interface CodexAuthToken {
  accessToken: string;
  accountId: string | null;
}

/**
 * Read the access token out of `~/.codex/auth.json` **without rewriting anything**.
 *
 * Only a ChatGPT-mode login carries a usable bearer token; API-key mode does not.
 */
export function extractCodexAccessToken(raw: unknown, now: number): CodexAuthToken | null {
  if (!isRecord(raw)) return null;
  if (raw["auth_mode"] !== "chatgpt" && raw["authMode"] !== "chatgpt") return null;
  const tokens = raw["tokens"];
  if (!isRecord(tokens)) return null;
  const accessToken = tokens["access_token"] ?? tokens["accessToken"];
  if (typeof accessToken !== "string" || accessToken.trim() === "") return null;
  if (!jwtUsable(accessToken, now)) return null;
  const accountId = tokens["account_id"] ?? tokens["accountId"];
  return {
    accessToken,
    accountId: typeof accountId === "string" && accountId !== "" ? accountId : null,
  };
}

/**
 * The last `token_count` event in a transcript tail, which carries the most recent rate limits.
 *
 * Lines are inspected newest-first and parsed individually: a rollout can contain megabytes of
 * unrelated JSON, and one malformed line must not discard an older but valid reading.
 */
export function findLastCodexRateLimits(lines: readonly string[]): unknown | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined || !line.includes("token_count")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed["type"] !== "event_msg") continue;
    const payload = parsed["payload"];
    if (!isRecord(payload) || payload["type"] !== "token_count") continue;
    const limits = payload["rate_limits"] ?? payload["rateLimits"];
    if (isRecord(limits)) return limits;
  }
  return null;
}
