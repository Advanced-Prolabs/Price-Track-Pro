import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";
import { deriveProfileId } from "../../src/sessions/manager.js";
import { apiKeyFingerprint } from "../helpers/preferences.js";

/**
 * P5 — the eight explicit reliability tests, plus the two P4 coverage gaps
 * (retry persistence across a restart, and recovery restoring eligibility).
 *
 * These assert the properties that only show up when the process boundary is
 * crossed: a retry that must survive a restart, a lease that must not lock a
 * monitor forever, two owners that must never share a profile, and a shutdown
 * that must not lose durable work.
 *
 * Everything runs against real PostgreSQL and real Chromium. "Restart" is
 * simulated the only honest way available in-process: every in-memory object
 * (repositories, browser engine, executor, scheduler, Fastify app) is thrown
 * away and rebuilt against the same database, precisely as a container restart
 * does. Nothing is left in memory between the two halves.
 */

let harness: Harness;
let fixtures: FixtureServer;

const OWNER_KEY = "p5-rel-owner-key-0123456789";
const OTHER_KEY = "p5-rel-other-key-0123456789";

beforeAll(async () => {
  harness = await createHarness({ env: { API_KEYS: `${OWNER_KEY},${OTHER_KEY}` } });
  fixtures = await startFixtureServer();
  await truncateAll(harness.pool);
}, 120_000);

afterEach(async () => {
  await truncateAll(harness.pool);
  fixtures.reset();
});

afterAll(async () => {
  await harness.close();
  await fixtures.close();
  await harness.pool.end();
});

const OWNER_HEADERS = (): Record<string, string> => ({ "x-api-key": OWNER_KEY });
const OTHER_HEADERS = (): Record<string, string> => ({ "x-api-key": OTHER_KEY });

/** A second, fully independent harness against the same database = a restart. */
async function restartedHarness(): Promise<Harness> {
  return createHarness({ env: { API_KEYS: `${OWNER_KEY},${OTHER_KEY}` }, workerId: "restarted-worker" });
}

async function registerAndQueue(
  target: Harness,
  options: { path: string; sessionId?: string; headers?: Record<string, string>; productId?: string } = {
    path: "/product/json-ld",
  },
): Promise<{ monitorId: string; executionId: string }> {
  const payload: Record<string, unknown> = {
    productId: options.productId ?? "reliability-product",
    productName: "Reliability product",
    url: fixtures.page(options.path),
    frequencySeconds: 300,
    currency: "AUD",
    callbackUrl: fixtures.page("/webhooks/price-track"),
  };
  if (options.sessionId) payload.sessionId = options.sessionId;

  const response = await target.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: options.headers ?? OWNER_HEADERS(),
    payload,
  });
  if (response.statusCode !== 201) {
    throw new Error(`monitor registration failed: ${response.statusCode} ${response.body}`);
  }
  const { monitorId } = response.json() as { monitorId: string };

  await target.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
    monitorId,
  ]);
  const scheduled = await target.scheduler.tick();
  if (scheduled.enqueued !== 1) {
    throw new Error(`scheduler did not enqueue exactly one execution: ${JSON.stringify(scheduled)}`);
  }
  const queued = await target.pool.query<{ id: string }>(
    "select id from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
    [monitorId],
  );
  return { monitorId, executionId: queued.rows[0]!.id };
}

// ---------------------------------------------------------------------------
// Explicit test 1 (and P4 gap A) — retry timing survives a restart
// ---------------------------------------------------------------------------
describe("explicit 1 — retry timing survives a restart", () => {
  it("keeps a persisted retry ineligible until its original time across a restart, then runs it once", async () => {
    const { monitorId } = await registerAndQueue(harness, { path: "/product/json-ld" });

    // Take the execution out of the way and record a retry with a known future
    // eligibility time, exactly as the executor would after a transient failure.
    await harness.pool.query("update monitor_executions set status = 'cancelled', finished_at = now() where monitor_id = $1", [
      monitorId,
    ]);
    const scheduledFor = new Date(Date.now() - 60_000);
    const eligibleAt = new Date(Date.now() + 30 * 60_000);
    const created = await harness.executions.createQueued({
      monitorId,
      trigger: "retry",
      scheduledFor,
      availableAt: eligibleAt,
      attempt: 1,
    });

    // Before the restart it cannot be claimed early.
    const earlyBefore = await harness.executions.claimDue(10, "worker-a", 120, new Date());
    expect(earlyBefore.map((execution) => execution.id)).not.toContain(created.id);

    // ---- restart: every in-memory object is discarded and rebuilt ----------
    const restarted = await restartedHarness();
    try {
      // The same row is still there, with the same eligibility time.
      const persisted = await restarted.executions.findById(created.id);
      expect(persisted).not.toBeNull();
      expect(persisted!.trigger).toBe("retry");
      expect(persisted!.status).toBe("queued");
      expect(persisted!.attempt).toBe(1);
      expect(persisted!.availableAt.getTime()).toBe(eligibleAt.getTime());

      // A fresh worker still cannot claim it before its time.
      const earlyAfter = await restarted.executions.claimDue(10, "worker-b", 120, new Date());
      expect(earlyAfter.map((execution) => execution.id)).not.toContain(created.id);

      // At its eligibility time it becomes claimable — and only once.
      const due = new Date(eligibleAt.getTime() + 1000);
      const claimed = await restarted.executions.claimDue(10, "worker-b", 120, due);
      expect(claimed.map((execution) => execution.id)).toEqual([created.id]);

      // A second worker cannot claim the same execution again.
      const competing = await restarted.executions.claimDue(10, "worker-c", 120, due);
      expect(competing).toHaveLength(0);

      // And it is processed exactly once.
      const rows = await restarted.pool.query<{ count: string }>(
        "select count(*)::text as count from monitor_executions where monitor_id = $1 and trigger = 'retry'",
        [monitorId],
      );
      expect(Number(rows.rows[0]!.count)).toBe(1);
    } finally {
      await restarted.close();
      await restarted.pool.end();
    }
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 2 (and P4 gap B) — recovery restores eligibility
// ---------------------------------------------------------------------------
describe("explicit 2 — recovery restores eligibility", () => {
  it("holds a monitor after a challenge and restores it only after an authorised renewal", async () => {
    const sessionResponse = await harness.app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OWNER_HEADERS(),
      payload: { url: fixtures.page("/product/json-ld") },
    });
    expect([200, 201]).toContain(sessionResponse.statusCode);
    const session = sessionResponse.json() as { sessionId: string };

    const { monitorId, executionId } = await registerAndQueue(harness, {
      path: "/product/local-captcha",
      sessionId: session.sessionId,
    });

    await harness.executor.tick();
    const row = await harness.pool.query<{ error_code: string | null }>(
      "select error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.error_code).toBe("CAPTCHA_REQUIRED");

    // Held: not eligible for normal scheduling.
    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    expect((await harness.scheduler.tick()).enqueued).toBe(0);

    // Authorised recovery: the owner renews the session and the page is clear.
    await harness.pool.query("update monitor_jobs set url = $2 where id = $1", [
      monitorId,
      fixtures.page("/product/json-ld"),
    ]);
    const renewed = await harness.app.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.sessionId}/renew`,
      headers: OWNER_HEADERS(),
      payload: { reason: "challenge cleared" },
    });
    expect(renewed.statusCode).toBe(200);

    // Eligibility is restored by the scheduler's resume pass.
    const resumed = await harness.scheduler.tick();
    expect(resumed.resumed).toBe(1);
    const cleared = await harness.monitors.findById(monitorId);
    expect(cleared!.interventionRequired).toBe(false);
    expect(cleared!.nextRunAt).not.toBeNull();

    // And a fresh execution succeeds, with no duplicate active execution.
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    await harness.scheduler.tick();
    await harness.executor.tick();

    const latest = await harness.pool.query<{ status: string; price: string | null }>(
      "select status, price from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
      [monitorId],
    );
    expect(latest.rows[0]!.status).toBe("success");
    expect(Number(latest.rows[0]!.price)).toBe(549);

    const active = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status in ('queued','running')",
      [monitorId],
    );
    expect(Number(active.rows[0]!.count)).toBeLessThanOrEqual(1);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 3 — browser resource cleanup
// ---------------------------------------------------------------------------
describe("explicit 3 — browser resource cleanup", () => {
  it("releases pages and ephemeral contexts after success, failure, timeout and crash", async () => {
    // A dedicated harness with persistent profiles disabled. A persistent
    // profile deliberately keeps its context open between runs (that is how a
    // retailer session survives), so it would mask an ephemeral-context leak.
    // With persistence off every context is ephemeral, and "zero contexts" is
    // then a real leak assertion.
    const isolated = await createHarness({
      env: {
        API_KEYS: `${OWNER_KEY},${OTHER_KEY}`,
        BROWSER_PERSISTENT_CONTEXT: "false",
        BROWSER_NAVIGATION_TIMEOUT_MS: "5000",
      },
      workerId: "cleanup-worker",
    });
    try {
      const clearMonitors = async (): Promise<void> => {
        await isolated.pool.query("delete from monitor_jobs");
      };

      // Success.
      await registerAndQueue(isolated, { path: "/product/json-ld" });
      await isolated.executor.tick();
      let browser = await isolated.browser.ensureBrowser();
      expect(browser.contexts().length).toBe(0);

      // Failure (404 is a permanent, non-intervention failure).
      await clearMonitors();
      await registerAndQueue(isolated, { path: "/product/not-found" });
      await isolated.executor.tick();
      browser = await isolated.browser.ensureBrowser();
      expect(browser.contexts().length).toBe(0);
      expect(browser.isConnected()).toBe(true);

      // Navigation timeout.
      await clearMonitors();
      await registerAndQueue(isolated, { path: "/product/never-responds" });
      await isolated.executor.tick();
      browser = await isolated.browser.ensureBrowser();
      expect(browser.contexts().length).toBe(0);

      // Network interruption.
      await clearMonitors();
      await registerAndQueue(isolated, { path: "/product/connection-reset" });
      await isolated.executor.tick();
      browser = await isolated.browser.ensureBrowser();
      expect(browser.contexts().length).toBe(0);

      // Crash: a fresh browser must come up clean afterwards.
      await clearMonitors();
      await registerAndQueue(isolated, { path: "/product/never-responds" });
      const tickPromise = isolated.executor.tick();
      const crashed = await isolated.browser.ensureBrowser();
      await new Promise((resolve) => setTimeout(resolve, 900));
      const cdp = await crashed.newBrowserCDPSession();
      void cdp.send("Browser.crash").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tickPromise;

      // Playwright reports a crash asynchronously, so wait (bounded) for the
      // engine to retire the crashed browser and hand back a replacement. If
      // the engine never replaced it this loop falls through and the assertions
      // below fail — surfacing a real defect rather than hiding one behind a
      // sleep.
      let fresh = crashed;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        fresh = await isolated.browser.ensureBrowser();
        if (fresh !== crashed && fresh.isConnected() && fresh.contexts().length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(fresh).not.toBe(crashed);
      expect(fresh.isConnected()).toBe(true);
      // The crashed browser's context was not leaked onto the replacement.
      expect(fresh.contexts().length).toBe(0);

      // A subsequent execution still works: the crash did not poison the engine.
      await clearMonitors();
      await registerAndQueue(isolated, { path: "/product/json-ld" });
      const after = await isolated.executor.tick();
      expect(after.succeeded).toBe(1);
      const settled = await isolated.browser.ensureBrowser();
      expect(settled.contexts().length).toBe(0);
    } finally {
      await isolated.close();
      await isolated.pool.end();
    }
  }, 240_000);
});

// ---------------------------------------------------------------------------
// Explicit test 4 — execution lease recovery
// ---------------------------------------------------------------------------
describe("explicit 4 — execution lease recovery", () => {
  it("recovers an execution abandoned by a dead worker so the monitor is not locked", async () => {
    const { monitorId, executionId } = await registerAndQueue(harness, { path: "/product/json-ld" });

    // Simulate a worker that claimed the execution and then died: the row is
    // 'running' with an expired lease owned by another worker id.
    await harness.pool.query(
      `update monitor_executions
          set status = 'running', started_at = now(), lease_owner = 'dead-worker',
              lease_expires_at = now() - interval '1 minute'
        where id = $1`,
      [executionId],
    );

    // A new worker recovers it: it is returned to the queue, not left running.
    const recovered = await harness.executions.recoverAbandoned(new Date(), "live-worker");
    expect(recovered).toBeGreaterThanOrEqual(1);

    const row = await harness.pool.query<{ status: string; lease_owner: string | null; attempt: number }>(
      "select status, lease_owner, attempt from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.status).toBe("queued");
    expect(row.rows[0]!.lease_owner).toBeNull();
    expect(row.rows[0]!.attempt).toBe(1);

    // The monitor's own scheduling lease is recovered too, so it can be due again.
    await harness.pool.query(
      `update monitor_jobs
          set lease_owner = 'dead-worker', lease_expires_at = now() - interval '1 minute',
              next_run_at = now() - interval '1 minute'
        where id = $1`,
      [monitorId],
    );
    const stale = await harness.monitors.releaseStaleLeases("live-worker", new Date());
    expect(stale).toBeGreaterThanOrEqual(1);
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.leaseOwner).toBeNull();

    // The recovered execution runs to completion on the live worker.
    const outcome = await harness.executor.tick();
    expect(outcome.claimed).toBe(1);
    const done = await harness.pool.query<{ status: string; lease_owner: string | null }>(
      "select status, lease_owner from monitor_executions where id = $1",
      [executionId],
    );
    expect(done.rows[0]!.status).toBe("success");
    expect(done.rows[0]!.lease_owner).toBeNull();
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 5 — concurrent worker protection
// ---------------------------------------------------------------------------
describe("explicit 5 — concurrent worker protection", () => {
  it("two competing executors process a queued execution exactly once", async () => {
    const { monitorId, executionId } = await registerAndQueue(harness, { path: "/product/json-ld" });

    const rival = harness.secondExecutor("rival-worker");
    const [a, b] = await Promise.all([harness.executor.tick(), rival.tick()]);

    // Exactly one worker claimed it.
    expect(a.claimed + b.claimed).toBe(1);

    // One execution row, one observation, one successful result.
    const executions = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1",
      [monitorId],
    );
    expect(Number(executions.rows[0]!.count)).toBe(1);
    const observations = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from price_observations where execution_id = $1",
      [executionId],
    );
    expect(Number(observations.rows[0]!.count)).toBe(1);

    const row = await harness.pool.query<{ status: string; lease_owner: string | null }>(
      "select status, lease_owner from monitor_executions where id = $1",
      [executionId],
    );
    expect(row.rows[0]!.status).toBe("success");
    expect(row.rows[0]!.lease_owner).toBeNull();
  }, 180_000);

  it("two competing schedulers enqueue one execution for a due monitor", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/monitors",
      headers: OWNER_HEADERS(),
      payload: {
        productId: "race-monitor",
        productName: "Race monitor",
        url: fixtures.page("/product/json-ld"),
        frequencySeconds: 300,
        currency: "AUD",
        callbackUrl: fixtures.page("/webhooks/price-track"),
      },
    });
    const { monitorId } = response.json() as { monitorId: string };
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);

    const rival = harness.secondScheduler("rival-scheduler");
    await Promise.all([harness.scheduler.tick(), rival.tick()]);

    const executions = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and trigger = 'scheduled'",
      [monitorId],
    );
    expect(Number(executions.rows[0]!.count)).toBe(1);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 6 — session isolation between owners
// ---------------------------------------------------------------------------
describe("explicit 6 — session isolation between owners", () => {
  it("refuses to bind one owner's session to another owner's monitor and derives distinct profiles", async () => {
    const created = await harness.app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OWNER_HEADERS(),
      payload: { url: fixtures.page("/product/json-ld") },
    });
    const session = created.json() as { sessionId: string; profileId: string };

    // The other owner cannot bind it: reported as NOT_FOUND so its existence is
    // not disclosed.
    const forbidden = await harness.app.inject({
      method: "POST",
      url: "/api/v1/monitors",
      headers: OTHER_HEADERS(),
      payload: {
        productId: "stolen-session",
        productName: "Stolen session",
        url: fixtures.page("/product/json-ld"),
        frequencySeconds: 300,
        currency: "AUD",
        callbackUrl: fixtures.page("/webhooks/price-track"),
        sessionId: session.sessionId,
      },
    });
    expect(forbidden.statusCode).toBe(404);

    // The session is invisible to the other owner through the API too.
    const read = await harness.app.inject({
      method: "GET",
      url: `/api/v1/sessions/${session.sessionId}`,
      headers: OTHER_HEADERS(),
    });
    expect(read.statusCode).toBe(404);

    // Profiles are derived per owner, so the two can never collide.
    const ownerId = `api_key:${apiKeyFingerprint(OWNER_KEY)}`;
    const otherId = `api_key:${apiKeyFingerprint(OTHER_KEY)}`;
    expect(deriveProfileId(ownerId, "127.0.0.1")).toBe(session.profileId);
    expect(deriveProfileId(otherId, "127.0.0.1")).not.toBe(session.profileId);
  }, 120_000);

  it("keeps two owners' concurrent executions on their own sessions", async () => {
    const first = await harness.app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OWNER_HEADERS(),
      payload: { url: fixtures.page("/product/json-ld") },
    });
    const second = await harness.app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OTHER_HEADERS(),
      payload: { url: fixtures.page("/product/json-ld") },
    });
    const firstSession = first.json() as { sessionId: string; profileId: string };
    const secondSession = second.json() as { sessionId: string; profileId: string };
    expect(firstSession.sessionId).not.toBe(secondSession.sessionId);
    expect(firstSession.profileId).not.toBe(secondSession.profileId);

    const a = await registerAndQueue(harness, {
      path: "/product/json-ld",
      sessionId: firstSession.sessionId,
      headers: OWNER_HEADERS(),
      productId: "owner-a-product",
    });
    const b = await registerAndQueue(harness, {
      path: "/product/json-ld",
      sessionId: secondSession.sessionId,
      headers: OTHER_HEADERS(),
      productId: "owner-b-product",
    });

    // Run both through the executor; each execution records its own session.
    await harness.executor.tick();
    await harness.executor.tick();

    const rows = await harness.pool.query<{ id: string; session_id: string | null; status: string }>(
      "select id, session_id, status from monitor_executions where id = any($1::text[])",
      [[a.executionId, b.executionId]],
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    expect(byId.get(a.executionId)!.session_id).toBe(firstSession.sessionId);
    expect(byId.get(b.executionId)!.session_id).toBe(secondSession.sessionId);
    expect(byId.get(a.executionId)!.session_id).not.toBe(byId.get(b.executionId)!.session_id);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 7 — persistence integrity across a restart
// ---------------------------------------------------------------------------
describe("explicit 7 — persistence integrity across a restart", () => {
  it("keeps monitor, session, execution and observation relationships intact", async () => {
    const sessionResponse = await harness.app.inject({
      method: "POST",
      url: "/api/v1/sessions",
      headers: OWNER_HEADERS(),
      payload: { url: fixtures.page("/product/json-ld") },
    });
    const session = sessionResponse.json() as { sessionId: string; profileId: string };

    const { monitorId, executionId } = await registerAndQueue(harness, {
      path: "/product/json-ld",
      sessionId: session.sessionId,
    });
    await harness.executor.tick();

    const restarted = await restartedHarness();
    try {
      // The monitor is still there, still bound to the same session and owner.
      const monitor = await restarted.monitors.findById(monitorId);
      expect(monitor).not.toBeNull();
      expect(monitor!.sessionId).toBe(session.sessionId);
      expect(monitor!.ownerId).toBe(`api_key:${apiKeyFingerprint(OWNER_KEY)}`);

      // The session survives with its profile and owner.
      const restoredSession = await restarted.sessions.getSessionById(session.sessionId);
      expect(restoredSession).not.toBeNull();
      expect(restoredSession!.profileId).toBe(session.profileId);
      expect(restoredSession!.ownerId).toBe(monitor!.ownerId);

      // The execution survives, still linked to the session and observation.
      const execution = await restarted.executions.findById(executionId);
      expect(execution).not.toBeNull();
      expect(execution!.status).toBe("success");
      expect(execution!.sessionId).toBe(session.sessionId);
      expect(execution!.observationId).not.toBeNull();

      // The observation survives and points at the right monitor and execution.
      const observation = await restarted.observations.findByExecution(executionId);
      expect(observation).not.toBeNull();
      expect(observation!.monitorId).toBe(monitorId);
      expect(observation!.executionId).toBe(executionId);
      expect(observation!.price).toBe(549);
      expect(observation!.currency).toBe("AUD");

      // No orphan rows were created by the restart.
      const counts = await restarted.pool.query<{ executions: string; observations: string }>(
        `select (select count(*) from monitor_executions)::text as executions,
                (select count(*) from price_observations)::text as observations`,
      );
      expect(Number(counts.rows[0]!.executions)).toBe(1);
      expect(Number(counts.rows[0]!.observations)).toBe(1);
    } finally {
      await restarted.close();
      await restarted.pool.end();
    }
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Explicit test 8 — graceful shutdown and restart
// ---------------------------------------------------------------------------
describe("explicit 8 — graceful shutdown and restart", () => {
  it("keeps queued work and an in-flight execution recoverable after a shutdown and restart", async () => {
    const { monitorId, executionId } = await registerAndQueue(harness, { path: "/product/json-ld" });

    // A second monitor is queued but not started: durable work must survive.
    const other = await registerAndQueue(harness, { path: "/product/rrp-sale", productId: "queued-product" });

    // The first execution is "in flight" when the process stops: running, with
    // a lease owned by this worker that is about to disappear.
    await harness.pool.query(
      `update monitor_executions
          set status = 'running', started_at = now(), lease_owner = $2,
              lease_expires_at = now() + interval '2 minutes'
        where id = $1`,
      [executionId, harness.workerId],
    );

    // ---- shutdown -----------------------------------------------------------
    await harness.close();

    // ---- restart ------------------------------------------------------------
    const restarted = await restartedHarness();
    try {
      // The queued work is still queued: nothing was lost by the stop.
      const queuedStill = await restarted.executions.findById(other.executionId);
      expect(queuedStill).not.toBeNull();
      expect(queuedStill!.status).toBe("queued");

      // Startup recovery: the abandoned lease is reclaimable once it expires.
      const later = new Date(Date.now() + 3 * 60_000);
      const recovered = await restarted.executions.recoverAbandoned(later, restarted.workerId);
      expect(recovered).toBeGreaterThanOrEqual(1);

      const recoveredRow = await restarted.executions.findById(executionId);
      expect(recoveredRow).not.toBeNull();
      expect(["queued", "cancelled"]).toContain(recoveredRow!.status);
      expect(recoveredRow!.status).toBe("queued");
      // The lease columns are not part of the mapped record, so read them from
      // the row itself: recovery must clear both.
      const leaseRow = await restarted.pool.query<{ lease_owner: string | null; lease_expires_at: Date | null }>(
        "select lease_owner, lease_expires_at from monitor_executions where id = $1",
        [executionId],
      );
      expect(leaseRow.rows[0]!.lease_owner).toBeNull();
      expect(leaseRow.rows[0]!.lease_expires_at).toBeNull();

      // No duplicate execution rows were created by the recovery.
      const counts = await restarted.pool.query<{ count: string }>(
        "select count(*)::text as count from monitor_executions",
      );
      expect(Number(counts.rows[0]!.count)).toBe(2);

      // The recovered execution runs to success on the new worker.
      await restarted.pool.query("update monitor_executions set available_at = now() - interval '1 minute' where status = 'queued'");
      const outcome = await restarted.executor.tick();
      expect(outcome.claimed).toBeGreaterThanOrEqual(1);

      const done = await restarted.pool.query<{ count: string }>(
        "select count(*)::text as count from monitor_executions where status = 'success'",
      );
      expect(Number(done.rows[0]!.count)).toBeGreaterThanOrEqual(1);

      // The monitor itself is still schedulable, not lost.
      const monitor = await restarted.monitors.findById(monitorId);
      expect(monitor).not.toBeNull();
      expect(monitor!.status).toBe("active");
      expect(monitor!.deletedAt).toBeNull();
    } finally {
      await restarted.close();
      await restarted.pool.end();
    }

    // The original harness is closed; rebuild it so afterEach/afterAll hooks
    // still have a live harness to clean up with.
    harness = await createHarness({ env: { API_KEYS: `${OWNER_KEY},${OTHER_KEY}` } });
  }, 240_000);
});
