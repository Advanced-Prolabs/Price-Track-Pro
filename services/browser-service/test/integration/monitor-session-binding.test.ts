import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";
import { deriveProfileId } from "../../src/sessions/manager.js";
import { apiKeyFingerprint } from "../helpers/preferences.js";

/**
 * P3 — monitor-to-session binding, end to end.
 *
 * Every assertion here runs against the real Fastify app, the real
 * repositories, real PostgreSQL and the real Chromium engine. Nothing is
 * mocked: a passing test proves the production path binds a monitor to a
 * session, validates that binding before writing, uses the session's profile
 * for the execution, records the session id on the execution, holds the
 * monitor for human intervention when the session cannot be used, and resumes
 * it once the session is renewable again.
 */

let harness: Harness;
let fixtures: FixtureServer;

const OWNER_KEY = "owner-one-api-key-0123456789";
const OTHER_KEY = "owner-two-api-key-0123456789";

beforeAll(async () => {
  harness = await createHarness({ env: { API_KEYS: `${OWNER_KEY},${OTHER_KEY}` } });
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

const OWNER_HEADERS = (): Record<string, string> => ({ "x-api-key": OWNER_KEY });
const OTHER_HEADERS = (): Record<string, string> => ({ "x-api-key": OTHER_KEY });

/** Creates a session through the real API route (which opens the browser once). */
async function createSessionViaApi(
  headers: Record<string, string>,
  path = "/product/json-ld",
): Promise<{ sessionId: string; profileId: string; health: string }> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers,
    payload: { url: fixtures.page(path) },
  });
  if (response.statusCode !== 201 && response.statusCode !== 200) {
    throw new Error(`session creation failed: ${response.statusCode} ${response.body}`);
  }
  const body = response.json() as { sessionId: string; profileId: string; health: string };
  return body;
}

/** The API error envelope is { error: { code, message, details } }. */
function errorCode(body: Record<string, unknown>): string | undefined {
  const err = body.error as { code?: string } | string | undefined;
  return typeof err === "string" ? err : err?.code;
}

function monitorBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    productId: "p3-product",
    productName: "P3 fixture product",
    url: fixtures.page("/product/json-ld"),
    frequencySeconds: 300,
    currency: "AUD",
    callbackUrl: fixtures.page("/webhooks/price-track"),
    ...overrides,
  };
}

async function registerMonitor(
  headers: Record<string, string>,
  overrides: Record<string, unknown> = {},
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers,
    payload: monitorBody(overrides),
  });
  return { statusCode: response.statusCode, body: response.json() as Record<string, unknown> };
}

/** Makes a monitor due, runs one scheduler pass and one executor pass. */
async function runDueMonitor(monitorId: string): Promise<string> {
  await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
    monitorId,
  ]);
  // The scheduler only enqueues for a monitor that is not held for intervention.
  await harness.pool.query("update monitor_jobs set intervention_required = false where id = $1", [monitorId]);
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

async function executionRow(executionId: string): Promise<{
  status: string;
  session_id: string | null;
  error_code: string | null;
  diagnostics: Record<string, unknown>;
}> {
  const result = await harness.pool.query<{
    status: string;
    session_id: string | null;
    error_code: string | null;
    diagnostics: Record<string, unknown>;
  }>("select status, session_id, error_code, diagnostics from monitor_executions where id = $1", [executionId]);
  return result.rows[0]!;
}

describe("P3.1 monitor creation with session binding", () => {
  it("binds a monitor to an own session and persists the binding", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    expect(session.sessionId).toMatch(/^ses_/);

    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    expect(created.statusCode).toBe(201);
    expect(created.body.sessionId).toBe(session.sessionId);

    const monitorId = created.body.monitorId as string;
    const stored = await harness.monitors.findById(monitorId);
    expect(stored).not.toBeNull();
    expect(stored!.sessionId).toBe(session.sessionId);
    expect(stored!.ownerId).toBe(`api_key:${apiKeyFingerprint(OWNER_KEY)}`);
    expect(stored!.interventionRequired).toBe(false);

    // The API exposes the binding back.
    const fetched = await harness.app.inject({
      method: "GET",
      url: `/api/v1/monitors/${monitorId}`,
      headers: OWNER_HEADERS(),
    });
    expect(fetched.statusCode).toBe(200);
    expect((fetched.json() as { sessionId: string }).sessionId).toBe(session.sessionId);
  }, 120_000);

  it("creates a monitor without a session (ephemeral execution)", async () => {
    const created = await registerMonitor(OWNER_HEADERS());
    expect(created.statusCode).toBe(201);
    expect(created.body.sessionId).toBeNull();

    const monitorId = created.body.monitorId as string;
    const stored = await harness.monitors.findById(monitorId);
    expect(stored!.sessionId).toBeNull();

    // An unbound monitor still executes, in a throwaway context.
    const executionId = await runDueMonitor(monitorId);
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(row.session_id).toBeNull();
  }, 120_000);
});

describe("P3.2 binding validation", () => {
  it("rejects binding to another owner's session without disclosing it", async () => {
    const theirs = await createSessionViaApi(OTHER_HEADERS());
    // Owner one may not use owner two's session: same 404 as a session that
    // does not exist, so the session's existence is not leaked.
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: theirs.sessionId });
    expect(created.statusCode).toBe(404);
    expect(errorCode(created.body)).toBe("NOT_FOUND_RESOURCE");
  }, 120_000);

  it("rejects a session established for a different retailer", async () => {
    // A session for 127.0.0.1 cannot be bound to a monitor on another host.
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), {
      url: "http://127.0.0.2:8080/product/json-ld",
      sessionId: session.sessionId,
    });
    expect(created.statusCode).toBe(400);
    expect(errorCode(created.body)).toBe("VALIDATION_ERROR");
  }, 120_000);

  it("rejects an expired session", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    await harness.pool.query("update browser_sessions set expires_at = now() - interval '1 hour' where session_id = $1", [
      session.sessionId,
    ]);
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    expect(created.statusCode).toBe(409);
    expect(errorCode(created.body)).toBe("CONFLICT");
  }, 120_000);

  it("rejects a retired session", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    await harness.sessions.retireSession(session.sessionId, `api_key:${apiKeyFingerprint(OWNER_KEY)}`, "test retire");
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    expect(created.statusCode).toBe(409);
    expect(errorCode(created.body)).toBe("CONFLICT");
  }, 120_000);

  it("rejects a session whose stored profile is missing (unusable)", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const store = harness.browser.profileStore;
    expect(store).not.toBeNull();
    await store!.remove(session.profileId);

    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    expect(created.statusCode).toBe(409);
    expect(errorCode(created.body)).toBe("CONFLICT");
  }, 120_000);

  it("validates the binding on PATCH too, so it cannot be bypassed", async () => {
    const theirs = await createSessionViaApi(OTHER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS());
    const monitorId = created.body.monitorId as string;

    const patched = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: OWNER_HEADERS(),
      payload: { sessionId: theirs.sessionId },
    });
    expect(patched.statusCode).toBe(404);

    const stored = await harness.monitors.findById(monitorId);
    expect(stored!.sessionId).toBeNull();
  }, 120_000);

  it("can unbind a session with an explicit null", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;

    const patched = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: OWNER_HEADERS(),
      payload: { sessionId: null },
    });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { sessionId: string | null }).sessionId).toBeNull();
    const stored = await harness.monitors.findById(monitorId);
    expect(stored!.sessionId).toBeNull();
  }, 120_000);
});

describe("P3.3 execution uses the bound session", () => {
  it("records the sessionId and uses the session's profile for the execution", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;

    const executionId = await runDueMonitor(monitorId);
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(row.session_id).toBe(session.sessionId);

    // The browser used the session's derived profile, not an ephemeral context.
    const diagnostics = row.diagnostics as {
      session?: { profileId?: string | null; sessionId?: string; persistent?: boolean };
    };
    expect(diagnostics.session?.sessionId).toBe(session.sessionId);
    expect(diagnostics.session?.profileId).toBe(session.profileId);
    expect(session.profileId).toBe(
      deriveProfileId(`api_key:${apiKeyFingerprint(OWNER_KEY)}`, "127.0.0.1"),
    );

    // The session was updated by the successful navigation.
    const updated = await harness.sessions.getSessionById(session.sessionId);
    expect(updated!.health).toBe("healthy");
    expect(updated!.lastSuccessfulNavigationAt).not.toBeNull();
    expect(updated!.lastUsedAt).not.toBeNull();
  }, 120_000);

  it("marks intervention when the bound session is a CAPTCHA challenge and stops the schedule", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    // Point the monitor at the CAPTCHA fixture, keeping the same host so the
    // session's retailer association still matches.
    const created = await registerMonitor(OWNER_HEADERS(), {
      url: fixtures.page("/product/captcha"),
      sessionId: session.sessionId,
    });
    const monitorId = created.body.monitorId as string;

    const executionId = await runDueMonitor(monitorId);
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("CAPTCHA_REQUIRED");
    expect(row.session_id).toBe(session.sessionId);

    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);
    expect(held!.interventionReason).toMatch(/captcha|challenge|bot/i);
    expect(held!.nextRunAt).toBeNull();

    // No retry row was enqueued for a challenge.
    const retries = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and trigger = 'retry'",
      [monitorId],
    );
    expect(Number(retries.rows[0]!.count)).toBe(0);

    // The session itself is now waiting on a human.
    const sessionAfter = await harness.sessions.getSessionById(session.sessionId);
    expect(sessionAfter!.health).toBe("needs_interaction");
  }, 120_000);

  it("does not claim a monitor held for intervention, so it consumes no capacity", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;
    // The real state after a challenge: the session needs a human and the
    // monitor is held. Nothing may clear the hold until the session is renewed.
    await harness.sessions.markInterventionRequired(session.sessionId, "challenge", "CAPTCHA_REQUIRED");
    await harness.monitors.markInterventionRequired(monitorId, "waiting on a human");

    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    const tick = await harness.scheduler.tick();
    expect(tick.due).toBe(0);
    expect(tick.enqueued).toBe(0);

    const queued = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1",
      [monitorId],
    );
    expect(Number(queued.rows[0]!.count)).toBe(0);
  }, 120_000);

  it("resumes a monitor once its session is renewed, without duplicating executions", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), {
      url: fixtures.page("/product/captcha"),
      sessionId: session.sessionId,
    });
    const monitorId = created.body.monitorId as string;

    await runDueMonitor(monitorId);
    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);

    // Renewal is an explicit human action: it visits the session's start URL.
    const renewed = await harness.app.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.sessionId}/renew`,
      headers: OWNER_HEADERS(),
      payload: { reason: "challenge cleared" },
    });
    expect(renewed.statusCode).toBe(200);
    expect((renewed.json() as { health: string }).health).toBe("healthy");

    // The monitor now points at a readable page; the first scheduler pass after
    // renewal clears the intervention and hands it back to the schedule.
    await harness.pool.query("update monitor_jobs set url = $2 where id = $1", [
      monitorId,
      fixtures.page("/product/json-ld"),
    ]);
    const resumed = await harness.scheduler.tick();
    expect(resumed.resumed).toBe(1);

    const cleared = await harness.monitors.findById(monitorId);
    expect(cleared!.interventionRequired).toBe(false);
    expect(cleared!.interventionReason).toBeNull();
    expect(cleared!.nextRunAt).not.toBeNull();

    // Resuming enqueued at most one execution: there is never a duplicate
    // active execution for the monitor while it comes back.
    const active = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status in ('queued','running')",
      [monitorId],
    );
    expect(Number(active.rows[0]!.count)).toBeLessThanOrEqual(1);

    // The original failed attempt is still in the history.
    const failed = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and error_code = 'CAPTCHA_REQUIRED'",
      [monitorId],
    );
    expect(Number(failed.rows[0]!.count)).toBe(1);

    // And the monitor can run again successfully through the same session.
    const executionId = await runDueMonitor(monitorId);
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(row.session_id).toBe(session.sessionId);
  }, 120_000);

  it("does not resume a monitor whose session was retired", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;
    await harness.monitors.markInterventionRequired(monitorId, "waiting on a human");
    await harness.sessions.retireSession(session.sessionId, `api_key:${apiKeyFingerprint(OWNER_KEY)}`, "gone");

    const tick = await harness.scheduler.tick();
    expect(tick.resumed).toBe(0);
    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);
  }, 120_000);

  it("fails the execution with SESSION_EXPIRED when the session expires after binding", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;

    await harness.pool.query("update browser_sessions set expires_at = now() - interval '1 hour' where session_id = $1", [
      session.sessionId,
    ]);

    const executionId = await runDueMonitor(monitorId);
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("SESSION_EXPIRED");
    expect(row.session_id).toBe(session.sessionId);

    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);
  }, 120_000);

  it("keeps the binding across a service restart", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;

    // A fresh harness over the same database is the "restarted" service.
    const restarted = await createHarness({ env: { API_KEYS: `${OWNER_KEY},${OTHER_KEY}` } });
    try {
      const reloaded = await restarted.monitors.findById(monitorId);
      expect(reloaded!.sessionId).toBe(session.sessionId);
      expect(reloaded!.ownerId).toBe(`api_key:${apiKeyFingerprint(OWNER_KEY)}`);

      const fetched = await restarted.app.inject({
        method: "GET",
        url: `/api/v1/monitors/${monitorId}`,
        headers: OWNER_HEADERS(),
      });
      expect(fetched.statusCode).toBe(200);
      expect((fetched.json() as { sessionId: string }).sessionId).toBe(session.sessionId);
    } finally {
      await restarted.close();
      await restarted.pool.end();
    }
  }, 120_000);

  it("prevents two workers from running the same monitor's execution concurrently", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;

    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    await harness.scheduler.tick();

    const second = harness.secondExecutor("second-worker");
    const [a, b] = await Promise.all([harness.executor.tick(), second.tick()]);
    expect(a.claimed + b.claimed).toBe(1);

    const runs = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status = 'success'",
      [monitorId],
    );
    expect(Number(runs.rows[0]!.count)).toBe(1);
  }, 120_000);

  it("exposes the intervention state through the monitor API", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());
    const created = await registerMonitor(OWNER_HEADERS(), { sessionId: session.sessionId });
    const monitorId = created.body.monitorId as string;
    await harness.monitors.markInterventionRequired(monitorId, "human needed");

    const response = await harness.app.inject({
      method: "GET",
      url: `/api/v1/monitors/${monitorId}`,
      headers: OWNER_HEADERS(),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      interventionRequired: boolean;
      interventionReason: string | null;
      interventionAt: string | null;
    };
    expect(body.interventionRequired).toBe(true);
    expect(body.interventionReason).toBe("human needed");
    expect(body.interventionAt).not.toBeNull();
  }, 120_000);

  it("keeps sessions owner scoped on read and derives per-owner profiles", async () => {
    const session = await createSessionViaApi(OWNER_HEADERS());

    // Sessions are strictly owner scoped at the repository level.
    const foreign = await harness.sessions.getSessionForOwner(session.sessionId, `api_key:${apiKeyFingerprint(OTHER_KEY)}`);
    expect(foreign).toBeNull();
    const own = await harness.sessions.getSessionForOwner(session.sessionId, `api_key:${apiKeyFingerprint(OWNER_KEY)}`);
    expect(own).not.toBeNull();

    // Two owners never derive the same profile for the same retailer, so one
    // owner's cookies cannot leak into another owner's browser profile.
    const ownerOneProfile = deriveProfileId(`api_key:${apiKeyFingerprint(OWNER_KEY)}`, "127.0.0.1");
    const ownerTwoProfile = deriveProfileId(`api_key:${apiKeyFingerprint(OTHER_KEY)}`, "127.0.0.1");
    expect(ownerOneProfile).toBe(session.profileId);
    expect(ownerTwoProfile).not.toBe(ownerOneProfile);
  }, 120_000);
});
