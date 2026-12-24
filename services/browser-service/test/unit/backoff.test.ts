import { describe, expect, it } from "vitest";
import { backoffDelayMs, shouldRetry } from "../../src/domain/backoff.js";

describe("backoffDelayMs", () => {
  it("doubles from the base delay", () => {
    expect(backoffDelayMs(1, 30, 3600)).toBe(30_000);
    expect(backoffDelayMs(2, 30, 3600)).toBe(60_000);
    expect(backoffDelayMs(3, 30, 3600)).toBe(120_000);
    expect(backoffDelayMs(4, 30, 3600)).toBe(240_000);
  });

  it("caps at the maximum delay", () => {
    expect(backoffDelayMs(10, 30, 3600)).toBe(3_600_000);
    expect(backoffDelayMs(50, 30, 3600)).toBe(3_600_000);
  });

  it("treats attempt 0 like attempt 1", () => {
    expect(backoffDelayMs(0, 10, 100)).toBe(10_000);
  });

  it("does not overflow for enormous attempt counts", () => {
    expect(backoffDelayMs(10_000, 30, 3600)).toBe(3_600_000);
  });
});

describe("shouldRetry", () => {
  it("retries transient failures while attempts remain", () => {
    expect(shouldRetry(0, 3, true)).toBe(true);
    expect(shouldRetry(2, 3, true)).toBe(true);
  });

  it("stops at the attempt budget", () => {
    expect(shouldRetry(3, 3, true)).toBe(false);
  });

  it("never retries a permanent failure", () => {
    expect(shouldRetry(0, 3, false)).toBe(false);
  });
});
