import { describe, expect, it } from "vitest";
import {
  clampRetryAfterMs,
  computeRetryDelayMs,
  DEFAULT_RETRY_JITTER_RATIO,
} from "../../src/domain/backoff.js";

/**
 * P4 — retry timing.
 *
 * The rules being asserted here are the ones that stop a poller turning a
 * flaky page into a retry storm: bounded exponential growth, positive-only
 * jitter, a hard maximum, and an untrusted Retry-After that can lengthen a
 * wait but never shorten one below the backoff, never trigger an instant
 * retry, and never park a monitor beyond the configured ceiling.
 */

const base = { baseDelaySeconds: 30, maxDelaySeconds: 3600 };

describe("clampRetryAfterMs", () => {
  it("keeps a reasonable value as-is", () => {
    expect(clampRetryAfterMs(5_000, 60_000)).toBe(5_000);
  });

  it("caps a value above the maximum", () => {
    expect(clampRetryAfterMs(10_000_000, 60_000)).toBe(60_000);
  });

  it("ignores missing, zero, negative and non-finite values", () => {
    expect(clampRetryAfterMs(null, 60_000)).toBeNull();
    expect(clampRetryAfterMs(undefined, 60_000)).toBeNull();
    expect(clampRetryAfterMs(0, 60_000)).toBeNull();
    expect(clampRetryAfterMs(-1, 60_000)).toBeNull();
    expect(clampRetryAfterMs(Number.NaN, 60_000)).toBeNull();
    expect(clampRetryAfterMs(Number.POSITIVE_INFINITY, 60_000)).toBeNull();
  });
});

describe("computeRetryDelayMs — exponential backoff", () => {
  it("doubles with each attempt, deterministically when jitter is disabled", () => {
    const at = (attempt: number) =>
      computeRetryDelayMs({ attempt, ...base, jitterRatio: 0 }).delayMs;
    expect(at(1)).toBe(30_000);
    expect(at(2)).toBe(60_000);
    expect(at(3)).toBe(120_000);
    expect(at(4)).toBe(240_000);
  });

  it("approaches but never exceeds the configured maximum", () => {
    const later = computeRetryDelayMs({ attempt: 20, ...base, jitterRatio: 0 }).delayMs;
    expect(later).toBe(3_600_000);
  });

  it("reports the backoff as the source when no Retry-After applies", () => {
    const result = computeRetryDelayMs({ attempt: 1, ...base, jitterRatio: 0 });
    expect(result.source).toBe("backoff");
  });
});

describe("computeRetryDelayMs — jitter", () => {
  it("never returns less than the deterministic backoff", () => {
    for (const r of [0, 0.1, 0.5, 0.9, 1]) {
      const { delayMs } = computeRetryDelayMs({ attempt: 2, ...base, random: () => r });
      expect(delayMs).toBeGreaterThanOrEqual(60_000);
    }
  });

  it("stays within the documented upper bound", () => {
    // upper bound = backoff * (1 + jitterRatio)
    const upper = Math.round(60_000 * (1 + DEFAULT_RETRY_JITTER_RATIO));
    for (const r of [0, 0.25, 0.5, 0.75, 1]) {
      const { delayMs } = computeRetryDelayMs({ attempt: 2, ...base, random: () => r });
      expect(delayMs).toBeLessThanOrEqual(upper);
    }
  });

  it("produces different delays for different drawn values", () => {
    const low = computeRetryDelayMs({ attempt: 2, ...base, random: () => 0 }).delayMs;
    const high = computeRetryDelayMs({ attempt: 2, ...base, random: () => 1 }).delayMs;
    expect(high).toBeGreaterThan(low);
  });

  it("treats an out-of-range jitter ratio safely", () => {
    const negative = computeRetryDelayMs({ attempt: 1, ...base, jitterRatio: -5, random: () => 1 });
    expect(negative.delayMs).toBe(30_000);
    const huge = computeRetryDelayMs({ attempt: 1, ...base, jitterRatio: 99, random: () => 1 });
    // ratio is clamped to 1, so at most 2x the backoff, still inside the cap.
    expect(huge.delayMs).toBeLessThanOrEqual(60_000);
  });

  it("still respects the maximum when jitter would push past it", () => {
    const { delayMs } = computeRetryDelayMs({
      attempt: 20,
      ...base,
      random: () => 1,
    });
    expect(delayMs).toBe(3_600_000);
  });

  it("ignores a random source that returns out-of-range numbers", () => {
    const below = computeRetryDelayMs({ attempt: 2, ...base, random: () => -3 });
    expect(below.delayMs).toBe(60_000);
    const above = computeRetryDelayMs({ attempt: 2, ...base, random: () => 42 });
    const capped = computeRetryDelayMs({ attempt: 2, ...base, random: () => 1 });
    expect(above.delayMs).toBe(capped.delayMs);
  });
});

describe("computeRetryDelayMs — Retry-After precedence", () => {
  it("honours a Retry-After longer than the backoff", () => {
    const result = computeRetryDelayMs({
      attempt: 1,
      ...base,
      retryAfterMs: 120_000,
      jitterRatio: 0,
    });
    expect(result.delayMs).toBe(120_000);
    expect(result.source).toBe("retry_after");
  });

  it("never shortens the wait below the backoff", () => {
    const result = computeRetryDelayMs({
      attempt: 3,
      ...base,
      retryAfterMs: 1_000,
      jitterRatio: 0,
    });
    // Attempt 3 backoff is 120s; a 1s Retry-After must not make it retry sooner.
    expect(result.delayMs).toBe(120_000);
    expect(result.source).toBe("backoff");
  });

  it("caps an absurd Retry-After at the configured maximum", () => {
    const result = computeRetryDelayMs({
      attempt: 1,
      ...base,
      retryAfterMs: Number.MAX_SAFE_INTEGER,
      jitterRatio: 0,
    });
    expect(result.delayMs).toBe(3_600_000);
    expect(result.source).toBe("retry_after");
  });

  it("ignores a Retry-After that would cause an immediate retry", () => {
    const result = computeRetryDelayMs({
      attempt: 1,
      ...base,
      retryAfterMs: 0,
      jitterRatio: 0,
    });
    expect(result.delayMs).toBe(30_000);
    expect(result.source).toBe("backoff");
  });

  it("ignores a negative or non-finite Retry-After", () => {
    const negative = computeRetryDelayMs({ attempt: 1, ...base, retryAfterMs: -5_000, jitterRatio: 0 });
    expect(negative.delayMs).toBe(30_000);
    const infinite = computeRetryDelayMs({ attempt: 1, ...base, retryAfterMs: Number.POSITIVE_INFINITY, jitterRatio: 0 });
    expect(infinite.delayMs).toBe(30_000);
    const nan = computeRetryDelayMs({ attempt: 1, ...base, retryAfterMs: Number.NaN, jitterRatio: 0 });
    expect(nan.delayMs).toBe(30_000);
  });
});

describe("computeRetryDelayMs — bounds", () => {
  it("never returns a delay below the base delay", () => {
    for (const attempt of [0, 1, 2, 3, 10, 1000]) {
      const { delayMs } = computeRetryDelayMs({ attempt, ...base });
      expect(delayMs).toBeGreaterThanOrEqual(30_000);
    }
  });

  it("never returns a delay above the maximum", () => {
    for (const attempt of [0, 1, 2, 3, 10, 1000]) {
      const { delayMs } = computeRetryDelayMs({ attempt, ...base, retryAfterMs: 1e12 });
      expect(delayMs).toBeLessThanOrEqual(3_600_000);
    }
  });

  it("returns a finite integer for every input", () => {
    const { delayMs } = computeRetryDelayMs({ attempt: Number.MAX_SAFE_INTEGER, ...base });
    expect(Number.isFinite(delayMs)).toBe(true);
    expect(Number.isInteger(delayMs)).toBe(true);
  });

  it("handles a maximum smaller than the base without breaking the bounds", () => {
    const { delayMs } = computeRetryDelayMs({
      attempt: 5,
      baseDelaySeconds: 600,
      maxDelaySeconds: 10,
    });
    expect(Number.isFinite(delayMs)).toBe(true);
    expect(delayMs).toBe(10_000);
  });
});
