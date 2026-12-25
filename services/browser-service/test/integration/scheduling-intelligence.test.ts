import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";

/**
 * P4 — scheduling intelligence against real PostgreSQL and real Chromium.
 *
 * These tests exercise the production scheduler and executor: priority
 * ordering of an actual due batch, staggered availability written to the
 * database, Retry-After honoured in the persisted retry row, and the
 * authentication classification travelling all the way to a stored error code
 * and an intervention flag.
 */

let harness: Harness;
let fixtures: FixtureServer;

beforeAll(async () => {
  harness = await createHarness({
    env: {
      SCHEDULER_BATCH_SIZE: "25",
      // The Retry-After fixture asks for 120s; raise the ceiling above that so
      // the header (not the cap) determines the scheduled retry time.
      RETRY_MAX_DELAY_SECONDS: "600",
    },
  });
  fixtures = await startFixtureServer();
  await truncateAll(harness.pool);
}, 120_000);

afterEach(async () => {
  await truncateAll(harness.pool);
});

afterAll(async () => {
  await harness.close();
  await fixtures.close();
  await harness.pool.end();
});

interface MonitorOptions {
  path?: string;
  priority?: number;
  dueMinutesAgo?: number;
  frequencySeconds?: number;
}

/** Creates a monitor directly, already due, with an optional configured priority. */
async function createDueMonitor(label: string, options: MonitorOptions = {}): Promise<string> {
  const path = options.path ?? "/product/json-ld";
  const frequencySeconds = options.frequencySeconds ?? 300;
  const dueMinutesAgo = options.dueMinutesAgo ?? 1;
  const monitor = await harness.monitors.create({
    productId: label,
    productName: `Product ${label}`,
    url: fixtures.page(path),
    domain: "127.0.0.1",
    frequencySeconds,
    currency: "AUD",
    callbackUrl: fixtures.page("/webhooks/price-track"),
    extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
    metadata: options.priority === undefined ? {} : { priority: options.priority },
    enabled: true,
    nextRunAt: new Date(Date.now() - dueMinutesAgo * 60_000),
  });
  return monitor.id;
}

async function queuedExecutionIds(): Promise<string[]> {
  const rows = await harness.pool.query<{ monitor_id: string; available_at: Date }>(
    "select monitor_id, available_at from monitor_executions where trigger = 'scheduled' order by created_at asc",
  );
  return rows.rows.map((row) => row.monitor_id);
}

async function runOneExecution(monitorId: string): Promise<string> {
  await harness.scheduler.tick();
  const queued = await harness.pool.query<{ id: string }>(
    "select id from monitor_executions where monitor_id = $1 and status = 'queued' order by created_at desc limit 1",
    [monitorId],
  );
  const executionId = queued.rows[0]?.id;
  if (!executionId) throw new Error(`no queued execution for monitor ${monitorId}`);
  await harness.executor.tick();
  return executionId;
}

describe("authentication classification through the real browser", () => {
  it("reports an HTTP 401 login wall as AUTHENTICATION_REQUIRED, not a generic block", async () => {
    const monitorId = await createDueMonitor("auth-required", { path: "/product/auth-required" });
    const executionId = await runOneExecution(monitorId);

    const row = await harness.pool.query<{ status: string; error_code: string | null }>(
      "select status, error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.status).toBe("failed");
    expect(row.rows[0]!.error_code).toBe("AUTHENTICATION_REQUIRED");

    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
    expect(monitor!.nextRunAt).toBeNull();
  }, 120_000);

  it("keeps a 403 with a login form as ACCESS_RESTRICTED", async () => {
    const monitorId = await createDueMonitor("forbidden-with-login", { path: "/product/forbidden-with-login" });
    const executionId = await runOneExecution(monitorId);

    const row = await harness.pool.query<{ error_code: string | null }>(
      "select error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.error_code).toBe("ACCESS_RESTRICTED");

    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
  }, 120_000);

  it("reports a CAPTCHA as CAPTCHA_REQUIRED, distinct from authentication", async () => {
    const monitorId = await createDueMonitor("captcha", { path: "/product/captcha" });
    const executionId = await runOneExecution(monitorId);

    const row = await harness.pool.query<{ error_code: string | null }>(
      "select error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.error_code).toBe("CAPTCHA_REQUIRED");
  }, 120_000);

  it("does not mark a plain 403 page as authentication required", async () => {
    const monitorId = await createDueMonitor("access-denied", { path: "/product/access-denied" });
    const executionId = await runOneExecution(monitorId);
    const row = await harness.pool.query<{ error_code: string | null }>(
      "select error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.error_code).toBe("ACCESS_RESTRICTED");
  }, 120_000);
});

describe("priority ordering of the due batch", () => {
  it("enqueues the highest configured priority monitors first", async () => {
    // Three due monitors with different configured priorities; the scheduler
    // must consider all of them and enqueue in priority order.
    const low = await createDueMonitor("low", { priority: 1 });
    const mid = await createDueMonitor("mid", { priority: 5 });
    const high = await createDueMonitor("high", { priority: 9 });

    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(3);

    // The enqueue order follows the priority ranking. We assert the ranking by
    // reading the created_at order of the executions.
    const rows = await harness.pool.query<{ monitor_id: string }>(
      "select monitor_id from monitor_executions where trigger = 'scheduled' order by created_at asc, id asc",
    );
    const order = rows.rows.map((row) => row.monitor_id);
    // The highest priority is enqueued first; the lowest last.
    expect(order[0]).toBe(high);
    expect(order[2]).toBe(low);
    expect(order).toContain(mid);
  }, 120_000);

  it("never enqueues a monitor held for intervention regardless of its priority", async () => {
    const held = await createDueMonitor("held", { priority: 10 });
    await harness.monitors.markInterventionRequired(held, "waiting on a human");
    const usable = await createDueMonitor("usable", { priority: 1 });

    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(1);
    const ids = await queuedExecutionIds();
    expect(ids).toEqual([usable]);
  }, 120_000);

  it("does not starve a low-priority monitor when a high-priority one is also due", async () => {
    // A high-priority monitor that already ran recently competes with a
    // low-priority monitor that has never run. Over a small batch both must
    // get through eventually: here we enqueue all three in one tick.
    const high = await createDueMonitor("high", { priority: 10 });
    const low = await createDueMonitor("low", { priority: 1, dueMinutesAgo: 3 });

    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(2);
    const ids = await queuedExecutionIds();
    expect(ids).toContain(high);
    expect(ids).toContain(low);
  }, 120_000);
});

describe("staggered scheduling", () => {
  it("writes the stagger offset into each execution's available_at", async () => {
    const staggered = await createHarness({
      env: { SCHEDULER_BATCH_SIZE: "25", SCHEDULER_STAGGER_MS: "2000" },
    });
    try {
      await truncateAll(staggered.pool);
      for (let i = 0; i < 3; i += 1) {
        await staggered.monitors.create({
          productId: `stagger-${i}`,
          productName: `Stagger ${i}`,
          url: fixtures.page("/product/json-ld"),
          domain: "127.0.0.1",
          frequencySeconds: 300,
          currency: "AUD",
          callbackUrl: fixtures.page("/webhooks/price-track"),
          extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
          metadata: {},
          enabled: true,
          nextRunAt: new Date(Date.now() - 60_000),
        });
      }

      const tick = await staggered.scheduler.tick();
      expect(tick.enqueued).toBe(3);

      const rows = await staggered.pool.query<{ available_at: Date }>(
        "select available_at from monitor_executions where trigger = 'scheduled' order by available_at asc",
      );
      const times = rows.rows.map((row) => row.available_at.getTime());
      expect(times).toHaveLength(3);
      // Each successive execution is at least the stagger apart.
      expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1_900);
      expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(1_900);
    } finally {
      await staggered.close();
      await staggered.pool.end();
    }
  }, 120_000);

  it("leaves the execution immediately available when stagger is zero", async () => {
    const monitorId = await createDueMonitor("no-stagger");
    const before = Date.now();
    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(1);
    const row = await harness.pool.query<{ available_at: Date }>(
      "select available_at from monitor_executions where monitor_id = $1",
      [monitorId],
    );
    expect(row.rows[0]!.available_at.getTime()).toBeGreaterThanOrEqual(before - 2_000);
  }, 120_000);
});

describe("Retry-After handling", () => {
  it("honours a Retry-After header when scheduling the retry", async () => {
    const monitorId = await createDueMonitor("retry-after", { path: "/product/rate-limited-retry-after" });
    const executionId = await runOneExecution(monitorId);

    const failed = await harness.pool.query<{ error_code: string | null }>(
      "select error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(failed.rows[0]!.error_code).toBe("RATE_LIMITED");

    // The fixture sends Retry-After: 120. The retry row must be scheduled at
    // least that far in the future (retry base delay in tests is 1s).
    const retry = await harness.pool.query<{ available_at: Date; attempt: number }>(
      "select available_at, attempt from monitor_executions where monitor_id = $1 and trigger = 'retry'",
      [monitorId],
    );
    expect(retry.rows).toHaveLength(1);
    expect(retry.rows[0]!.attempt).toBe(1);
    expect(retry.rows[0]!.available_at.getTime()).toBeGreaterThan(Date.now() + 110_000);
  }, 120_000);

  it("uses bounded backoff when no Retry-After is present", async () => {
    const monitorId = await createDueMonitor("plain-rate-limit", { path: "/product/rate-limited" });
    await runOneExecution(monitorId);
    const retry = await harness.pool.query<{ available_at: Date }>(
      "select available_at from monitor_executions where monitor_id = $1 and trigger = 'retry'",
      [monitorId],
    );
    expect(retry.rows).toHaveLength(1);
    const delay = retry.rows[0]!.available_at.getTime() - Date.now();
    // Test config: base 1s, max 60s. A single attempt is 1s plus jitter (<=20%),
    // so well under the 60s ceiling and not in the past.
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(delay).toBeLessThanOrEqual(65_000);
  }, 120_000);

  it("does not enqueue a retry for a permanent authentication failure", async () => {
    const monitorId = await createDueMonitor("auth-no-retry", { path: "/product/auth-required" });
    await runOneExecution(monitorId);
    const retries = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and trigger = 'retry'",
      [monitorId],
    );
    expect(Number(retries.rows[0]!.count)).toBe(0);
  }, 120_000);
});

describe("concurrency and lease protection", () => {
  it("two competing schedulers never enqueue the same monitor twice", async () => {
    await createDueMonitor("race-1", { priority: 5 });
    await createDueMonitor("race-2", { priority: 4 });

    const other = harness.secondScheduler("worker-b");
    const [a, b] = await Promise.all([harness.scheduler.tick(), other.tick()]);

    const total = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where trigger = 'scheduled'",
    );
    expect(Number(total.rows[0]!.count)).toBeLessThanOrEqual(a.enqueued + b.enqueued);
    const typed = (await harness.pool.query<{ monitor_id: string; count: string }>(
      "select monitor_id, count(*)::text as count from monitor_executions group by monitor_id",
    )).rows;
    for (const row of typed) {
      expect(Number(row.count)).toBe(1);
    }
  }, 120_000);

  it("a staggered execution is not claimed before its available_at", async () => {
    const staggered = await createHarness({
      env: { SCHEDULER_BATCH_SIZE: "25", SCHEDULER_STAGGER_MS: "60000" },
    });
    try {
      await truncateAll(staggered.pool);
      for (let i = 0; i < 2; i += 1) {
        await staggered.monitors.create({
          productId: `delayed-${i}`,
          productName: `Delayed ${i}`,
          url: fixtures.page("/product/json-ld"),
          domain: "127.0.0.1",
          frequencySeconds: 300,
          currency: "AUD",
          callbackUrl: fixtures.page("/webhooks/price-track"),
          extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
          metadata: {},
          enabled: true,
          nextRunAt: new Date(Date.now() - 60_000),
        });
      }

      const tick = await staggered.scheduler.tick();
      expect(tick.enqueued).toBe(2);

      // The second execution is 60s in the future, so a claim right now returns
      // only the first (immediately available) one.
      const claimed = await staggered.executions.claimDue(10, "worker-a", 120, new Date());
      expect(claimed.length).toBe(1);

      // Once its time arrives it becomes claimable.
      const later = new Date(Date.now() + 61_000);
      const claimedLater = await staggered.executions.claimDue(10, "worker-a", 120, later);
      expect(claimedLater.length).toBe(1);
    } finally {
      await staggered.close();
      await staggered.pool.end();
    }
  }, 120_000);
});
