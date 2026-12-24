import { describe, expect, it } from "vitest";
import { ConcurrencyGate } from "../../src/scheduler/gate.js";
import { newExecutionId, newEventId, newMonitorId, newId } from "../../src/domain/ids.js";
import { buildPriceResultEvent } from "../../src/events/payload.js";
import type { ExecutionOutcome, MonitorRecord } from "../../src/domain/types.js";
import { authenticate, extractPresentedKey, fingerprintApiKey } from "../../src/api/auth.js";

describe("ConcurrencyGate", () => {
  it("runs work and releases the slot afterwards", async () => {
    const gate = new ConcurrencyGate(2, 1, 0);
    let active = 0;
    let peak = 0;
    const run = () =>
      gate.run("site", async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
        return "done";
      });
    await Promise.all([run(), run(), run()]);
    expect(peak).toBe(1);
    expect(gate.snapshot().total).toBe(0);
  });

  it("honours the global ceiling across different sites", async () => {
    const gate = new ConcurrencyGate(2, 5, 0);
    let active = 0;
    let peak = 0;
    const run = (key: string) =>
      gate.run(key, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
      });
    await Promise.all([run("a"), run("b"), run("c"), run("d")]);
    expect(peak).toBe(2);
  });

  it("releases the slot when the work throws", async () => {
    const gate = new ConcurrencyGate(1, 1, 0);
    await expect(
      gate.run("site", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(gate.snapshot().total).toBe(0);
    // The gate is reusable after a failure.
    await expect(gate.run("site", async () => "ok")).resolves.toBe("ok");
  });

  it("enforces minimum spacing between starts on the same key", async () => {
    const gate = new ConcurrencyGate(2, 2, 60);
    const starts: number[] = [];
    await gate.run("site", async () => {
      starts.push(Date.now());
    });
    await gate.run("site", async () => {
      starts.push(Date.now());
    });
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(55);
  });
});

describe("ids", () => {
  it("generates unique, prefixed ids", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newMonitorId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id.startsWith("mon_")).toBe(true);
    expect(newExecutionId().startsWith("exec_")).toBe(true);
    expect(newEventId().startsWith("evt_")).toBe(true);
  });

  it("generates time-sortable ids", async () => {
    const first = newId("x");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = newId("x");
    expect(second > first).toBe(true);
  });
});

describe("buildPriceResultEvent", () => {
  const monitor = {
    id: "mon_test",
    productId: "PT-12345",
    productName: "Sony WH-1000XM6",
    url: "https://www.jbhifi.com.au/products/sony",
    domain: "www.jbhifi.com.au",
    frequencySeconds: 300,
    currency: "AUD",
    status: "active",
    enabled: true,
    callbackUrl: "https://app.example.com/webhooks",
    extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [] },
    metadata: {},
    nextRunAt: null,
    lastRunAt: null,
    lastStatus: null,
    lastErrorCode: null,
    consecutiveFailures: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    registeredAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    pausedAt: null,
    deletedAt: null,
    ownerId: null,
    sessionId: null,
    interventionRequired: false,
    interventionReason: null,
    interventionAt: null,
  } as MonitorRecord;

  const observedAt = new Date("2026-01-01T12:00:00Z");

  it("builds a success event with the price and no error", () => {
    const outcome: ExecutionOutcome = {
      status: "success",
      price: 549,
      currency: "AUD",
      availability: "In stock",
      confidence: 0.97,
      extractionMethod: "json_ld_offer",
      priceType: "current",
      rrp: null,
      sourceUrl: "https://www.jbhifi.com.au/products/sony",
      diagnostics: {},
    };
    const event = buildPriceResultEvent({
      eventId: "evt_001",
      executionId: "exec_001",
      monitor,
      status: "success",
      outcome,
      observedAt,
      trigger: "scheduled",
      attempt: 0,
    });
    expect(event).toMatchObject({
      eventId: "evt_001",
      eventType: "price.monitor.result",
      executionId: "exec_001",
      monitorId: "mon_test",
      productId: "PT-12345",
      status: "success",
      price: 549,
      currency: "AUD",
      availability: "In stock",
      confidence: 0.97,
      extractionMethod: "json_ld_offer",
      sourceUrl: "https://www.jbhifi.com.au/products/sony",
      observedAt: "2026-01-01T12:00:00.000Z",
    });
    expect(event.errorCode).toBeUndefined();
  });

  it("builds a failure event with an error code and no price", () => {
    const outcome: ExecutionOutcome = {
      status: "failed",
      errorCode: "ACCESS_RESTRICTED",
      errorMessage: "The retailer refused access (HTTP 403)",
      httpStatus: 403,
      diagnostics: {},
    };
    const event = buildPriceResultEvent({
      eventId: "evt_002",
      executionId: "exec_002",
      monitor,
      status: "failed",
      outcome,
      observedAt,
      trigger: "scheduled",
      attempt: 0,
    });
    expect(event.status).toBe("failed");
    expect(event.errorCode).toBe("ACCESS_RESTRICTED");
    expect(event.error).toContain("403");
    expect(event.price).toBeUndefined();
    expect(event.currency).toBeUndefined();
  });

  it("never emits a zero price on failure", () => {
    const event = buildPriceResultEvent({
      eventId: "evt_003",
      executionId: "exec_003",
      monitor,
      status: "failed",
      outcome: { status: "failed", errorCode: "PRICE_NOT_FOUND", errorMessage: "no price", diagnostics: {} },
      observedAt,
      trigger: "retry",
      attempt: 2,
    });
    expect(event.price).toBeUndefined();
    expect(JSON.stringify(event)).not.toContain('"price":0');
  });
});

describe("api auth", () => {
  const keys = ["test-api-key-0123456789abcdef", "second-api-key-0123456789"];

  it("extracts a key from X-API-Key", () => {
    expect(extractPresentedKey({ "x-api-key": "abc" })).toBe("abc");
  });

  it("extracts a key from a Bearer header", () => {
    expect(extractPresentedKey({ authorization: "Bearer abc" })).toBe("abc");
    expect(extractPresentedKey({ authorization: "bearer  abc  " })).toBe("abc");
  });

  it("returns null when no key is presented", () => {
    expect(extractPresentedKey({})).toBeNull();
    expect(extractPresentedKey({ authorization: "Basic abc" })).toBeNull();
  });

  it("accepts a valid key and returns its fingerprint", () => {
    const result = authenticate(keys[0]!, keys);
    expect(result.ok).toBe(true);
    expect(result.fingerprint).toBe(fingerprintApiKey(keys[0]!));
  });

  it("rejects an invalid or missing key", () => {
    expect(authenticate("wrong-key-000000000000", keys)).toEqual({ ok: false, reason: "invalid" });
    expect(authenticate(null, keys)).toEqual({ ok: false, reason: "missing" });
  });

  it("accepts any of the configured keys", () => {
    expect(authenticate(keys[1]!, keys).ok).toBe(true);
  });
});
