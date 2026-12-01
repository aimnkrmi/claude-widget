import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { normalizeAntigravityQuota, normalizeCodexUsage, worstAntigravityWindows } from "../src/main/normalize";
import {
  extractCodexAccessToken,
  findLastCodexRateLimits,
  jwtUsable,
  newestByMtime,
  parseHubDiscovery,
  selectLiveHub,
} from "../src/main/providers/discovery";
import { resolveActiveProvider, worstLevel } from "../src/main/providers/shared";
import { reconcileConfig } from "../src/main/store";

const FIXTURES = join(__dirname, "..", "..", "test", "fixtures");

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

function jwt(payload: object): string {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.signature`;
}

describe("normalizeCodexUsage", () => {
  it("reads the app-server camelCase result", () => {
    const usage = normalizeCodexUsage(fixture("codex-app-server.json"));
    assert.equal(usage.session?.percentUsed, 10);
    assert.equal(usage.session?.resetsAt, 1794663438000);
    assert.equal(usage.weekly?.percentUsed, 53);
    assert.equal(usage.weekly?.resetsAt, 1795061181000);
    assert.equal(usage.planLabel, "Plus");
    assert.equal(usage.rateLimited, false);
  });

  it("reads the wham/usage snake_case body", () => {
    const usage = normalizeCodexUsage(fixture("codex-wham.json"));
    assert.equal(usage.session?.percentUsed, 10);
    assert.equal(usage.weekly?.percentUsed, 53);
    assert.equal(usage.weekly?.resetsAt, 1795061181000);
    assert.equal(usage.rateLimited, false);
  });

  it("reads a session-log rate_limits object", () => {
    const usage = normalizeCodexUsage(fixture("codex-session-log.json"));
    assert.equal(usage.session?.percentUsed, 10);
    assert.equal(usage.weekly?.percentUsed, 53);
    assert.match(usage.session?.rawKind ?? "", /300m/);
  });

  it("classifies by duration, so a Team weekly-only plan still maps to weekly", () => {
    const usage = normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 40, windowDurationMins: 10080 } } });
    assert.equal(usage.session, null);
    assert.equal(usage.weekly?.percentUsed, 40);
  });

  it("leaves a missing secondary window null", () => {
    const usage = normalizeCodexUsage({ primary: { usedPercent: 20, windowDurationMins: 300 } });
    assert.equal(usage.session?.percentUsed, 20);
    assert.equal(usage.weekly, null);
  });

  it("flags rate limits from limit_reached, allowed, and a 100% window", () => {
    assert.equal(normalizeCodexUsage({ ...(fixture("codex-wham.json") as object), limit_reached: true }).rateLimited, true);
    assert.equal(normalizeCodexUsage({ allowed: false, primary: { usedPercent: 10 } }).rateLimited, true);
    assert.equal(normalizeCodexUsage({ primary: { usedPercent: 100 } }).rateLimited, true);
  });

  it("returns empty usage for hostile input", () => {
    for (const bad of [null, undefined, 42, "usage", [], true]) {
      const usage = normalizeCodexUsage(bad);
      assert.equal(usage.session, null);
      assert.equal(usage.weekly, null);
      assert.equal(usage.planLabel, null);
      assert.equal(usage.rateLimited, false);
    }
  });
});

describe("normalizeAntigravityQuota", () => {
  it("reads grouped pools and uses 1 - remainingFraction", () => {
    const result = normalizeAntigravityQuota(fixture("antigravity-grouped.json"));
    assert.equal(result.pools.length, 2);
    const gemini = result.pools.find((pool) => pool.id === "gemini");
    assert.equal(gemini?.session?.percentUsed, 10);
    assert.equal(gemini?.weekly?.percentUsed, 50);
    assert.equal(gemini?.session?.resetsAt, Date.parse("2026-11-16T12:00:00.000Z"));
    const thirdParty = result.pools.find((pool) => pool.id === "3p");
    assert.equal(thirdParty?.weekly?.percentUsed, 53);
    assert.equal(result.rateLimited, false);
  });

  it("aggregates the worst session and weekly value across pools", () => {
    const result = normalizeAntigravityQuota(fixture("antigravity-grouped.json"));
    const worst = worstAntigravityWindows(result.pools);
    assert.equal(worst.session?.percentUsed, 10);
    assert.equal(worst.weekly?.percentUsed, 53);
  });

  it("accepts a legacy flat buckets list as one pool", () => {
    const result = normalizeAntigravityQuota(fixture("antigravity-legacy.json"));
    assert.equal(result.pools.length, 1);
    assert.equal(result.pools[0]?.id, "main");
    assert.equal(result.pools[0]?.session?.percentUsed, 20);
    assert.equal(result.pools[0]?.weekly?.percentUsed, 60);
  });

  it("accepts the response.groups wrapper", () => {
    const result = normalizeAntigravityQuota(fixture("antigravity-response-groups.json"));
    assert.equal(result.pools[0]?.session?.percentUsed, 25);
    assert.equal(result.pools[0]?.weekly?.percentUsed, 75);
  });

  it("leaves the 5-hour window null for a starter account", () => {
    const result = normalizeAntigravityQuota(fixture("antigravity-starter.json"));
    assert.equal(result.pools[0]?.session, null);
    assert.equal(result.pools[0]?.weekly?.percentUsed, 38);
  });

  it("marks an exhausted bucket as rate limited", () => {
    const result = normalizeAntigravityQuota({
      groups: [{ displayName: "Gemini", buckets: [{ bucketId: "gemini-5h", remainingFraction: 0 }] }],
    });
    assert.equal(result.rateLimited, true);
    assert.equal(result.pools[0]?.session?.percentUsed, 100);
  });

  it("slugs an unknown group name", () => {
    const result = normalizeAntigravityQuota({
      groups: [{ displayName: "Nova Models", buckets: [{ bucketId: "nova-weekly", remainingFraction: 0.5 }] }],
    });
    assert.equal(result.pools[0]?.id, "nova-models");
  });

  it("returns no pools for hostile input", () => {
    for (const bad of [null, undefined, 7, "quota", []]) {
      const result = normalizeAntigravityQuota(bad);
      assert.deepEqual(result.pools, []);
      assert.equal(result.rateLimited, false);
    }
  });
});

describe("local source discovery", () => {
  it("parses a hub discovery file and rejects unusable ones", () => {
    const parsed = parseHubDiscovery({ pid: 1234, httpsPort: 52100, httpPort: 52101, csrfToken: "token", lsVersion: "2.28.2" });
    assert.equal(parsed?.pid, 1234);
    assert.equal(parsed?.httpsPort, 52100);
    assert.equal(parsed?.csrfToken, "token");
    assert.equal(parseHubDiscovery({ httpsPort: 1 }), null);
    assert.equal(parseHubDiscovery({ pid: 10 }), null);
    assert.equal(parseHubDiscovery("nope"), null);
  });

  it("picks the newest live hub and skips stale pids", () => {
    const hub = (pid: number): { path: string; mtimeMs: number; discovery: NonNullable<ReturnType<typeof parseHubDiscovery>> } => ({
      path: `hub_${pid}.json`,
      mtimeMs: pid,
      discovery: { pid, httpsPort: 1, httpPort: 2, csrfToken: "x", lsVersion: null },
    });
    const selected = selectLiveHub([hub(1), hub(2), hub(3)], (pid) => pid === 2);
    assert.equal(selected?.discovery.pid, 2);
    assert.equal(selectLiveHub([hub(1)], () => false), null);
  });

  it("bounds a file list to the newest entries", () => {
    const newest = newestByMtime([{ mtimeMs: 1 }, { mtimeMs: 3 }, { mtimeMs: 2 }], 2);
    assert.deepEqual(newest.map((entry) => entry.mtimeMs), [3, 2]);
  });

  it("accepts a JWT only while exp is in the future", () => {
    const now = 1_800_000_000_000;
    assert.equal(jwtUsable(jwt({ exp: now / 1000 + 60 }), now), true);
    assert.equal(jwtUsable(jwt({ exp: now / 1000 - 60 }), now), false);
    assert.equal(jwtUsable(jwt({}), now), false);
    assert.equal(jwtUsable("not-a-jwt", now), false);
  });

  it("extracts a token only from a valid ChatGPT-mode auth file", () => {
    const now = 1_800_000_000_000;
    const token = jwt({ exp: now / 1000 + 600 });
    const auth = { auth_mode: "chatgpt", tokens: { access_token: token, account_id: "acct" } };
    assert.deepEqual(extractCodexAccessToken(auth, now), { accessToken: token, accountId: "acct" });
    assert.equal(extractCodexAccessToken({ auth_mode: "apikey", tokens: { access_token: token } }, now), null);
    assert.equal(extractCodexAccessToken({ auth_mode: "chatgpt", tokens: {} }, now), null);
    const expired = jwt({ exp: now / 1000 - 600 });
    assert.equal(extractCodexAccessToken({ auth_mode: "chatgpt", tokens: { access_token: expired } }, now), null);
  });

  it("finds the last token_count rate limits and ignores malformed lines", () => {
    const older = JSON.stringify({
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 5 } } },
    });
    const newer = JSON.stringify({
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: 42 } } },
    });
    const limits = findLastCodexRateLimits(["noise", older, "{not json token_count", newer]);
    assert.deepEqual(limits, { primary: { used_percent: 42 } });
    assert.equal(findLastCodexRateLimits(["noise", "{broken"]), null);
  });
});

describe("aggregate provider selection", () => {
  it("falls back to Claude when the selected provider disappeared", () => {
    assert.equal(resolveActiveProvider(["claude", "codex"], "antigravity"), "claude");
    assert.equal(resolveActiveProvider(["claude", "codex"], "codex"), "codex");
    assert.equal(resolveActiveProvider([], "codex"), "claude");
  });

  it("lets alert win over warn across providers", () => {
    assert.equal(worstLevel(["ok", "warn", "alert"]), "alert");
    assert.equal(worstLevel(["ok", "warn"]), "warn");
    assert.equal(worstLevel(["ok", "unknown"]), "ok");
    assert.equal(worstLevel(["unknown"]), "unknown");
  });

  it("validates the persisted active provider", () => {
    assert.equal(reconcileConfig({}).activeProvider, "claude");
    assert.equal(reconcileConfig({ activeProvider: "codex" }).activeProvider, "codex");
    assert.equal(reconcileConfig({ activeProvider: "gemini" }).activeProvider, "claude");
  });
});
