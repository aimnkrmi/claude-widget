import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseRetryAfter } from "../src/main/oauth";
import { isStatuslineFresh, nextDelayMs, pickReading, type SourceReading } from "../src/main/poller";
import { EMPTY_USAGE } from "../src/main/normalize";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe("poll scheduling", () => {
  it("uses the configured interval when no reset is near", () => {
    assert.equal(nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 10, resets: [NOW + 3 * 3_600_000] }), 10 * MIN);
  });

  it("never goes below the 5-minute floor for the interval", () => {
    assert.equal(nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 1, resets: [] }), 5 * MIN);
  });

  it("pulls the next poll forward to just after an upcoming reset", () => {
    assert.equal(nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 5, resets: [NOW + 2 * MIN, null] }), 3 * MIN);
  });

  it("ignores resets that are already in the past, so it cannot tight-loop", () => {
    assert.equal(nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 5, resets: [NOW - 1, NOW] }), 5 * MIN);
  });

  it("waits at least a minute even for an imminent reset", () => {
    const delay = nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 5, resets: [NOW + 1] });
    assert.ok(delay >= MIN, `expected >= ${MIN}, got ${delay}`);
  });

  it("follows the backoff ladder when throttled, regardless of resets", () => {
    const base = { now: NOW, throttled: true, intervalMinutes: 5, resets: [NOW + MIN] };
    assert.equal(nextDelayMs({ ...base, backoffIndex: 0 }), 15 * MIN);
    assert.equal(nextDelayMs({ ...base, backoffIndex: 1 }), 30 * MIN);
    assert.equal(nextDelayMs({ ...base, backoffIndex: 3 }), 60 * MIN);
    assert.equal(nextDelayMs({ ...base, backoffIndex: 99 }), 60 * MIN);
  });

  it("lets a longer Retry-After override the ladder, plus a one second margin", () => {
    const base = { now: NOW, throttled: true, backoffIndex: 0, intervalMinutes: 5, resets: [] };
    assert.equal(nextDelayMs({ ...base, retryAfterMs: 60 * MIN }), 60 * MIN + 1_000);
  });

  it("never waits less than the ladder, even if Retry-After is short or absent", () => {
    const base = { now: NOW, throttled: true, backoffIndex: 0, intervalMinutes: 5, resets: [] };
    assert.equal(nextDelayMs({ ...base, retryAfterMs: 30_000 }), 15 * MIN);
    assert.equal(nextDelayMs({ ...base, retryAfterMs: null }), 15 * MIN);
  });

  it("caps an absurd Retry-After at six hours", () => {
    const base = { now: NOW, throttled: true, backoffIndex: 0, intervalMinutes: 5, resets: [] };
    assert.equal(nextDelayMs({ ...base, retryAfterMs: 72 * 60 * MIN }), 6 * 60 * MIN);
  });

  it("ignores Retry-After when not throttled", () => {
    assert.equal(
      nextDelayMs({ now: NOW, throttled: false, backoffIndex: 0, intervalMinutes: 10, resets: [], retryAfterMs: 60 * MIN }),
      10 * MIN,
    );
  });
});

describe("Retry-After parsing", () => {
  it("reads delta-seconds", () => {
    assert.equal(parseRetryAfter("3600"), 3_600_000);
    assert.equal(parseRetryAfter(" 90 "), 90_000);
  });

  it("treats missing, zero and garbage as no hint", () => {
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter(""), null);
    assert.equal(parseRetryAfter("0"), null);
    assert.equal(parseRetryAfter("soon"), null);
  });

  it("reads an HTTP date relative to now, and ignores a past one", () => {
    const now = Date.parse("2026-12-10T04:00:00Z");
    assert.equal(parseRetryAfter("Thu, 10 Dec 2026 05:00:00 GMT", now), 3_600_000);
    assert.equal(parseRetryAfter("Thu, 10 Dec 2026 03:00:00 GMT", now), null);
  });
});

describe("source precedence", () => {
  const reading = (at: number): SourceReading => ({ usage: { ...EMPTY_USAGE }, at });

  it("treats a statusline reading as fresh for 15 minutes", () => {
    assert.equal(isStatuslineFresh(reading(NOW - 14 * MIN), NOW), true);
    assert.equal(isStatuslineFresh(reading(NOW - 16 * MIN), NOW), false);
    assert.equal(isStatuslineFresh(null, NOW), false);
  });

  it("prefers the newer reading and gives ties to the statusline", () => {
    const old = reading(NOW - 10 * MIN);
    const recent = reading(NOW - MIN);
    assert.equal(pickReading(old, recent, false).source, "statusline");
    assert.equal(pickReading(recent, old, false).source, "oauth");
    assert.equal(pickReading(recent, reading(recent.at), false).source, "statusline");
  });

  it("falls back to whichever source exists, and reports a failing endpoint as cached", () => {
    const r = reading(NOW);
    assert.equal(pickReading(r, null, false).source, "oauth");
    assert.equal(pickReading(r, null, true).source, "oauth-cached");
    assert.equal(pickReading(null, r, true).source, "statusline");
    assert.deepEqual(pickReading(null, null, false), { source: "unknown", reading: null });
  });
});
