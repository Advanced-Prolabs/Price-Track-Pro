import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";

/**
 * Scheduler, lease and execution-claim behaviour against real PostgreSQL.
 *
 * These tests do not use Chromium: they exercise the durable scheduling layer
 * in isolation. The executor is driven with a stub browser so the lease and
 * duplicate-suppression logic can be asserted without a page load.
 */

let harness: Harness;

beforeAll(async () => {
  harness = await createHarness({ env: { MAX_CONCURRENT_EXECUTIONS: "2" } });
});

afterEach(async () => {
  await truncateAll(harness.pool);
});

afterAll(async () => {
  await harness.close();
  await harness.pool.end();
});

/** Inserts a monitor directly, normally already due. */
async function insertMonitor(options: { due?: boolean; frequencySeconds?: number; enabled?: boolean } = {}) {
  const due = options.due ?? true;
  const frequencySeconds = options.frequencySeconds ?? 300;
  const nextRunAt = new Date(Date.now() + (due ? -60_000 : frequencySeconds * 1000));
  return harness.monitors.create({
    productId: "scheduler-product",
    productName: "Scheduled product",
    url: "http://127.0.0.1:8080/product/json-ld",
    domain: "127.0.0.1",
    frequencySeconds,
    currency: "AUD",
    callbackUrl: "http://127.0.0.1:8080/webhooks/price-track",
    extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
    metadata: {},
    enabled: options.enabled ?? true,
    nextRunAt,
  });
}

describe("scheduling a due monitor", () => {
  it("enqueues exactly one execution and advances the schedule", async () => {
    const monitor = await insertMonitor();

    const result = await harness.scheduler.tick();
    expect(result.due).toBe(1);
    expect(result.enqueued).toBe(1);

    const executions = await harness.pool.query<{ status: string; trigger: string }>(
      "select status, trigger from monitor_executions where monitor_id = $1",
      [monitor.id],
    );
    expect(executions.rowCount).toBe(1);
    expect(executions.rows[0]!.status).toBe("queued");
    expect(executions.rows[0]!.trigger).toBe("scheduled");

    const after = await harness.pool.query<{ next_run_at: Date; lease_owner: string | null }>(
      "select next_run_at, lease_owner from monitor_jobs where id = $1",
      [monitor.id],
    );
    expect(after.rows[0]!.next_run_at.getTime()).toBeGreaterThan(Date.now());
    expect(after.rows[0]!.lease_owner).toBeNull();
  });

  it("does not enqueue a monitor that is not due", async () => {
    await insertMonitor({ due: false });
    const result = await harness.scheduler.tick();
    expect(result.due).toBe(0);
    expect(result.enqueued).toBe(0);

    const rows = await harness.pool.query<{ count: string }>("select count(*)::text as count from monitor_executions");
    expect(Number(rows.rows[0]!.count)).toBe(0);
  });

  it("respects the configured frequency when advancing the schedule", async () => {
    const monitor = await insertMonitor({ frequencySeconds: 600 });
    const dueAt = monitor.nextRunAt!;
    await harness.scheduler.tick();

    const row = await harness.pool.query<{ next_run_at: Date }>(
      "select next_run_at from monitor_jobs where id = $1",
      [monitor.id],
    );
    // computeNextRun advances from the previous slot in whole periods, so the
    // new slot is exactly one frequency after the old one and is in the future.
    const nextRunAt = row.rows[0]!.next_run_at.getTime();
    expect(nextRunAt).toBeGreaterThan(Date.now());
    expect(nextRunAt - dueAt.getTime()).toBe(600_000);
  });

  it("never enqueues two active executions for the same monitor", async () => {
    const monitor = await insertMonitor();

    // First tick enqueues; the execution stays active. A second tick must not
    // add another because next_run_at moved forward.
    await harness.scheduler.tick();
    const second = await harness.scheduler.tick();
    expect(second.due).toBe(0);

    const rows = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1",
      [monitor.id],
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
  });

  it("skips a monitor whose execution is already active even if it becomes due again", async () => {
    const monitor = await insertMonitor();
    await harness.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "manual",
      scheduledFor: new Date(),
    });

    // Force the monitor to look due again; the active-execution index must win.
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitor.id,
    ]);

    const result = await harness.scheduler.tick();
    expect(result.due).toBe(1);
    expect(result.enqueued).toBe(0);
    expect(result.skippedDuplicate).toBe(1);
  });

  it("does not schedule a paused monitor", async () => {
    const monitor = await insertMonitor();
    await harness.monitors.pause(monitor.id);
    const result = await harness.scheduler.tick();
    expect(result.due).toBe(0);
    expect(result.enqueued).toBe(0);
  });

  it("does not schedule a deleted monitor", async () => {
    const monitor = await insertMonitor();
    await harness.monitors.softDelete(monitor.id);
    const result = await harness.scheduler.tick();
    expect(result.due).toBe(0);

    const rows = await harness.pool.query<{ count: string }>("select count(*)::text as count from monitor_executions");
    expect(Number(rows.rows[0]!.count)).toBe(0);
  });

  it("does not schedule when the scheduler is disabled", async () => {
    const disabled = await createHarness({ env: { SCHEDULER_ENABLED: "false" } });
    try {
      const monitor = await disabled.monitors.create({
        productId: "disabled-product",
        productName: null,
        url: "http://127.0.0.1:8080/product/json-ld",
        domain: "127.0.0.1",
        frequencySeconds: 300,
        currency: "AUD",
        callbackUrl: "http://127.0.0.1:8080/webhooks/price-track",
        extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
        metadata: {},
        enabled: true,
        nextRunAt: new Date(Date.now() - 60_000),
      });
      const result = await disabled.scheduler.tick();
      expect(result.due).toBe(0);
      expect(result.enqueued).toBe(0);

      const rows = await disabled.pool.query<{ count: string }>(
        "select count(*)::text as count from monitor_executions where monitor_id = $1",
        [monitor.id],
      );
      expect(Number(rows.rows[0]!.count)).toBe(0);
    } finally {
      await disabled.close();
    }
  });
});

describe("scheduler leasing and concurrency", () => {
  it("a claimed monitor carries a lease that is released when the enqueue succeeds", async () => {
    const monitor = await insertMonitor();
    const claimedBefore = await harness.monitors.claimDue(25, "worker-a", 120, new Date());

    expect(claimedBefore).toHaveLength(1);
    expect(claimedBefore[0]!.leaseOwner).toBe("worker-a");
    expect(claimedBefore[0]!.leaseExpiresAt).not.toBeNull();

    // Complete the enqueue the way the scheduler does.
    await harness.executions.createOrReuseQueued({ monitorId: monitor.id, trigger: "scheduled", scheduledFor: new Date() });
    await harness.monitors.advanceSchedule(monitor.id, new Date(Date.now() + 300_000));

    const after = await harness.pool.query<{ lease_owner: string | null; lease_expires_at: Date | null }>(
      "select lease_owner, lease_expires_at from monitor_jobs where id = $1",
      [monitor.id],
    );
    expect(after.rows[0]!.lease_owner).toBeNull();
    expect(after.rows[0]!.lease_expires_at).toBeNull();
  });

  it("two schedulers competing for the same monitor enqueue only one execution", async () => {
    await insertMonitor();
    const other = harness.secondScheduler("worker-b");

    const [a, b] = await Promise.all([
      harness.scheduler.tick(),
      other.tick(),
    ]);

    // Only one of them won the claim; the other saw nothing due.
    expect(a.enqueued + b.enqueued).toBeLessThanOrEqual(1);
    expect(a.due + b.due).toBeLessThanOrEqual(1);

    const rows = await harness.pool.query<{ count: string }>("select count(*)::text as count from monitor_executions");
    expect(Number(rows.rows[0]!.count)).toBeLessThanOrEqual(1);
  });

  it("a lease held by an active worker stops another scheduler from claiming", async () => {
    const monitor = await insertMonitor();

    // Worker A claims and holds the lease (simulating an in-progress tick).
    const claimed = await harness.monitors.claimDue(25, "worker-a", 120, new Date());
    expect(claimed).toHaveLength(1);

    // Worker B ticks: the monitor is leased and not expired, so it is invisible.
    const b = harness.secondScheduler("worker-b");
    const result = await b.tick();
    expect(result.due).toBe(0);

    // A second claim by B also returns nothing.
    const bClaim = await harness.monitors.claimDue(25, "worker-b", 120, new Date());
    expect(bClaim).toHaveLength(0);

    // Worker A can finish and the row is intact.
    const row = await harness.pool.query<{ lease_owner: string }>(
      "select lease_owner from monitor_jobs where id = $1",
      [monitor.id],
    );
    expect(row.rows[0]!.lease_owner).toBe("worker-a");
  });

  it("recovers a lease whose owner crashed and is recovered on restart", async () => {
    const monitor = await insertMonitor();

    // Simulate a worker that crashed while holding the lease: an expired lease.
    await harness.monitors.claimDue(25, "crashed-worker", 120, new Date(Date.now() - 10_000));
    await harness.pool.query(
      "update monitor_jobs set lease_expires_at = now() - interval '1 minute' where id = $1",
      [monitor.id],
    );

    // A new worker starts: the startup sweep releases stale leases.
    const released = await harness.monitors.releaseStaleLeases("fresh-worker", new Date());
    expect(released).toBe(1);

    // The fresh worker can now claim the monitor.
    const reclaimed = await harness.monitors.claimDue(25, "fresh-worker", 120, new Date());
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]!.id).toBe(monitor.id);
    expect(reclaimed[0]!.leaseOwner).toBe("fresh-worker");
  });

  it("claims only due monitors, respecting the batch size", async () => {
    for (let i = 0; i < 5; i += 1) {
      await insertMonitor({ due: true });
    }
    const claimed = await harness.monitors.claimDue(2, "worker-a", 120, new Date());
    expect(claimed).toHaveLength(2);
  });

  it("releases a lease when a monitor was paused between claim and enqueue", async () => {
    const monitor = await insertMonitor();
    const claimed = await harness.monitors.claimDue(25, "worker-a", 120, new Date());
    expect(claimed).toHaveLength(1);

    await harness.monitors.pause(monitor.id);
    await harness.monitors.releaseLease(monitor.id);

    const row = await harness.pool.query<{ lease_owner: string | null }>(
      "select lease_owner from monitor_jobs where id = $1",
      [monitor.id],
    );
    expect(row.rows[0]!.lease_owner).toBeNull();
  });
});

describe("execution claim and lease recovery", () => {
  it("claims a queued execution and marks it running with a lease", async () => {
    const monitor = await insertMonitor();
    const { execution } = await harness.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "manual",
      scheduledFor: new Date(),
    });

    const claimed = await harness.executions.claimDue(2, "worker-a", 120, new Date());
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.id).toBe(execution.id);
    expect(claimed[0]!.status).toBe("running");

    const row = await harness.pool.query<{ status: string; lease_owner: string; lease_expires_at: Date | null }>(
      "select status, lease_owner, lease_expires_at from monitor_executions where id = $1",
      [execution.id],
    );
    expect(row.rows[0]!.status).toBe("running");
    expect(row.rows[0]!.lease_owner).toBe("worker-a");
    expect(row.rows[0]!.lease_expires_at).not.toBeNull();
  });

  it("two executors competing claim a queued execution only once", async () => {
    const monitor = await insertMonitor();
    await harness.executions.createOrReuseQueued({ monitorId: monitor.id, trigger: "manual", scheduledFor: new Date() });

    const [a, b] = await Promise.all([
      harness.executions.claimDue(2, "worker-a", 120, new Date()),
      harness.executions.claimDue(2, "worker-b", 120, new Date()),
    ]);
    expect(a.length + b.length).toBe(1);
  });

  it("recovers an execution left running by a crashed worker", async () => {
    const monitor = await insertMonitor();
    const { execution } = await harness.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "manual",
      scheduledFor: new Date(),
    });

    // Worker A claims it, then its lease expires (it crashed).
    await harness.executions.claimDue(2, "crashed-worker", 120, new Date());
    await harness.pool.query(
      "update monitor_executions set lease_expires_at = now() - interval '1 minute' where id = $1",
      [execution.id],
    );

    // Worker B starts up: recoverAbandoned requeues it (the monitor is active).
    const recovered = await harness.executions.recoverAbandoned(new Date(), "fresh-worker");
    expect(recovered).toBeGreaterThanOrEqual(1);

    const row = await harness.pool.query<{ status: string; attempt: number; lease_owner: string | null }>(
      "select status, attempt, lease_owner from monitor_executions where id = $1",
      [execution.id],
    );
    expect(row.rows[0]!.status).toBe("queued");
    expect(row.rows[0]!.attempt).toBe(1);
    expect(row.rows[0]!.lease_owner).toBeNull();

    // The fresh worker can claim it again.
    const reclaimed = await harness.executions.claimDue(2, "fresh-worker", 120, new Date());
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]!.id).toBe(execution.id);
  });

  it("cancels an abandoned execution when the monitor was deleted", async () => {
    const monitor = await insertMonitor();
    const { execution } = await harness.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "manual",
      scheduledFor: new Date(),
    });
    await harness.executions.claimDue(2, "crashed-worker", 120, new Date());
    await harness.pool.query(
      "update monitor_executions set lease_expires_at = now() - interval '1 minute' where id = $1",
      [execution.id],
    );
    await harness.monitors.softDelete(monitor.id);

    await harness.executions.recoverAbandoned(new Date(), "fresh-worker");

    const row = await harness.pool.query<{ status: string; error_code: string }>(
      "select status, error_code from monitor_executions where id = $1",
      [execution.id],
    );
    expect(row.rows[0]!.status).toBe("cancelled");
    expect(row.rows[0]!.error_code).toBe("SHUTDOWN");
  });

  it("does not recover a lease that has not expired", async () => {
    const monitor = await insertMonitor();
    const { execution } = await harness.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "manual",
      scheduledFor: new Date(),
    });
    await harness.executions.claimDue(2, "worker-a", 600, new Date());

    const recovered = await harness.executions.recoverAbandoned(new Date(), "worker-b");
    expect(recovered).toBe(0);

    const row = await harness.pool.query<{ status: string }>(
      "select status from monitor_executions where id = $1",
      [execution.id],
    );
    expect(row.rows[0]!.status).toBe("running");
  });

  it("restart recovery keeps scheduled work: backfills a missing schedule", async () => {
    const monitor = await insertMonitor({ due: false });
    // Simulate a data condition where the schedule was lost.
    await harness.pool.query("update monitor_jobs set next_run_at = null where id = $1", [monitor.id]);

    const backfilled = await harness.monitors.backfillMissingSchedules();
    expect(backfilled).toBe(1);

    const row = await harness.pool.query<{ next_run_at: Date | null }>(
      "select next_run_at from monitor_jobs where id = $1",
      [monitor.id],
    );
    expect(row.rows[0]!.next_run_at).not.toBeNull();
  });
});
