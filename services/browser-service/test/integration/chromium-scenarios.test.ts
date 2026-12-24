import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";

/**
 * P5 — the twelve Chromium scenarios, end to end.
 *
 * Every test here drives the REAL Chromium engine through the REAL scheduler,
 * executor, repositories and Fastify app against REAL PostgreSQL, with a
 * deterministic in-process HTTP fixture server standing in for a retailer.
 * Nothing is mocked and nothing touches the internet.
 *
 * The original P5 specification (the numbered list of 12 scenarios and the eight
 * explicit tests) could not be recovered from the repository, its docs or its
 * git history — see the P5 report. The scenario numbering below therefore
 * follows the technical categories in the P5 directive, and the traceability
 * table in the report maps each one to its test.
 */

let harness: Harness;
let fixtures: FixtureServer;

const OWNER_KEY = "p5-owner-key-0123456789abcdef";
const OTHER_KEY = "p5-other-key-0123456789abcdef";

beforeAll(async () => {
  harness = await createHarness({
    env: {
      API_KEYS: `${OWNER_KEY},${OTHER_KEY}`,
      // Prohibited destination used by the blocked-redirect scenario.
      BLOCKED_CIDRS: "169.254.169.254/32",
      // Short navigation budget so a page that never answers fails promptly.
      BROWSER_NAVIGATION_TIMEOUT_MS: "5000",
    },
  });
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

interface Queued {
  monitorId: string;
  executionId: string;
}

/** Registers a monitor through the real API, makes it due and enqueues one run. */
async function queueMonitor(options: {
  path: string;
  currency?: string;
  productId?: string;
  sessionId?: string;
  headers?: Record<string, string>;
}): Promise<Queued> {
  const payload: Record<string, unknown> = {
    productId: options.productId ?? "p5-product",
    productName: "P5 fixture product",
    url: fixtures.page(options.path),
    frequencySeconds: 300,
    currency: options.currency ?? "AUD",
    callbackUrl: fixtures.page("/webhooks/price-track"),
  };
  if (options.sessionId) payload.sessionId = options.sessionId;

  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: options.headers ?? OWNER_HEADERS(),
    payload,
  });
  if (response.statusCode !== 201) {
    throw new Error(`monitor registration failed: ${response.statusCode} ${response.body}`);
  }
  const { monitorId } = response.json() as { monitorId: string };

  await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
    monitorId,
  ]);
  const scheduled = await harness.scheduler.tick();
  if (scheduled.enqueued !== 1) {
    throw new Error(`scheduler did not enqueue exactly one execution: ${JSON.stringify(scheduled)}`);
  }
  const queued = await harness.pool.query<{ id: string }>(
    "select id from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
    [monitorId],
  );
  return { monitorId, executionId: queued.rows[0]!.id };
}

interface ExecutionRow {
  status: string;
  price: string | null;
  currency: string | null;
  availability: string | null;
  confidence: string | null;
  extraction_method: string | null;
  source_url: string | null;
  error_code: string | null;
  error_message: string | null;
  http_status: number | null;
  observation_id: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  session_id: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  diagnostics: Record<string, unknown>;
}

async function executionRow(executionId: string): Promise<ExecutionRow> {
  const result = await harness.pool.query<ExecutionRow>(
    `select status, price, currency, availability, confidence, extraction_method, source_url,
            error_code, error_message, http_status, observation_id, lease_owner, lease_expires_at,
            session_id, started_at, finished_at, diagnostics
       from monitor_executions where id = $1`,
    [executionId],
  );
  return result.rows[0]!;
}

async function retryRows(monitorId: string): Promise<Array<{ attempt: number; available_at: Date; status: string }>> {
  const result = await harness.pool.query<{ attempt: number; available_at: Date; status: string }>(
    "select attempt, available_at, status from monitor_executions where monitor_id = $1 and trigger = 'retry' order by created_at asc",
    [monitorId],
  );
  return result.rows;
}

/** Creates a session through the real API (which opens the browser once). */
async function createSessionViaApi(path = "/product/json-ld"): Promise<{ sessionId: string; profileId: string }> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/sessions",
    headers: OWNER_HEADERS(),
    payload: { url: fixtures.page(path) },
  });
  if (response.statusCode !== 201 && response.statusCode !== 200) {
    throw new Error(`session creation failed: ${response.statusCode} ${response.body}`);
  }
  return response.json() as { sessionId: string; profileId: string };
}

// ---------------------------------------------------------------------------
// Scenario 1 — normal navigation
// ---------------------------------------------------------------------------
describe("scenario 1 — normal navigation through the real browser", () => {
  it("navigates a product page, extracts the price and records the execution", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/json-ld" });

    const outcome = await harness.executor.tick();
    expect(outcome.claimed).toBe(1);
    expect(outcome.succeeded).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(row.http_status).toBe(200);
    expect(Number(row.price)).toBe(549);
    expect(row.currency).toBe("AUD");
    expect(row.error_code).toBeNull();
    expect(row.observation_id).not.toBeNull();
    // The final URL is the page that was actually read.
    expect(row.source_url).toBe(fixtures.page("/product/json-ld"));
    expect(row.started_at).not.toBeNull();
    expect(row.finished_at).not.toBeNull();
    // The lease is released when the execution completes.
    expect(row.lease_owner).toBeNull();

    // The observation is persisted and linked to the execution.
    const observation = await harness.observations.findByExecution(executionId);
    expect(observation).not.toBeNull();
    expect(observation!.monitorId).toBe(monitorId);
    expect(observation!.price).toBe(549);
    expect(observation!.currency).toBe("AUD");
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 2 — redirect handling
// ---------------------------------------------------------------------------
describe("scenario 2 — redirect handling", () => {
  it("follows a single redirect and reports the final destination URL", async () => {
    const { executionId } = await queueMonitor({ path: "/redirect/to-json-ld" });
    const outcome = await harness.executor.tick();
    expect(outcome.succeeded).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(549);
    // Success through a redirect must never be labelled a blocked redirect.
    expect(row.error_code).toBeNull();
    // The final URL is the destination, not the redirector.
    expect(row.source_url).toBe(fixtures.page("/product/json-ld"));

    const redirects = row.diagnostics.redirects as Array<{ from: string; to: string; status: number }> | undefined;
    expect(Array.isArray(redirects)).toBe(true);
    expect(redirects!.length).toBeGreaterThanOrEqual(1);
    expect(redirects![0]!.to).toContain("/product/json-ld");
  }, 120_000);

  it("follows a two-hop redirect chain and reaches the product page", async () => {
    const { executionId } = await queueMonitor({
      path: "/redirect/chain?to=%2Fredirect%2Fto-json-ld",
    });
    const outcome = await harness.executor.tick();
    expect(outcome.succeeded).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(row.source_url).toBe(fixtures.page("/product/json-ld"));
    const redirects = row.diagnostics.redirects as Array<{ to: string }> | undefined;
    expect(redirects!.length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it("fails a redirect loop instead of hanging, and never reports a price", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/redirect/loop" });
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    // Chromium stops the loop itself; the engine surfaces it as a transport or
    // timeout failure, never as a silent success.
    expect(["NETWORK_ERROR", "NAVIGATION_TIMEOUT", "TOO_MANY_REDIRECTS"]).toContain(row.error_code);
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    // The loop is bounded, so no unbounded retry storm: at most one retry row.
    expect((await retryRows(monitorId)).length).toBeLessThanOrEqual(1);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 3 — blocked redirect classification
// ---------------------------------------------------------------------------
describe("scenario 3 — blocked redirect classification", () => {
  it("classifies a redirect to a prohibited destination as BLOCKED_REDIRECT and does not retry", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/redirect/to-blocked" });
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("BLOCKED_REDIRECT");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    // Distinct from a transient network failure and from ordinary access denial.
    expect(row.error_code).not.toBe("NETWORK_ERROR");
    expect(row.error_code).not.toBe("ACCESS_RESTRICTED");
    // Permanent: no automatic retry.
    expect(await retryRows(monitorId)).toHaveLength(0);
    // The prohibited destination is recorded for the operator, and Chromium was
    // never allowed to connect to it.
    const blocked = row.diagnostics.blockedRequests as Array<{ url: string }>;
    expect(blocked.map((entry) => entry.url)).toContain("http://169.254.169.254/latest/meta-data/");
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 4 — authentication-required pages
// ---------------------------------------------------------------------------
describe("scenario 4 — authentication-required pages", () => {
  it("reports AUTHENTICATION_REQUIRED for an HTTP 401 and holds the monitor", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/auth-required" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("AUTHENTICATION_REQUIRED");
    expect(row.price).toBeNull();

    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
    expect(monitor!.nextRunAt).toBeNull();

    // Held for intervention: the scheduler does not poll it again.
    const before = fixtures.hits["/product/auth-required"] ?? 0;
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(0);
    expect(fixtures.hits["/product/auth-required"] ?? 0).toBe(before);
  }, 120_000);

  it("reports AUTHENTICATION_REQUIRED for a 200 login wall", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/login-wall" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.error_code).toBe("AUTHENTICATION_REQUIRED");
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
  }, 120_000);

  it("reports AUTHENTICATION_REQUIRED for a bare password form", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/password-form" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.error_code).toBe("AUTHENTICATION_REQUIRED");
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 5 — CAPTCHA / challenge detection
// ---------------------------------------------------------------------------
describe("scenario 5 — CAPTCHA and challenge detection", () => {
  it("reports CAPTCHA_REQUIRED, persists intervention and suspends retries", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/local-captcha" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("CAPTCHA_REQUIRED");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();

    // Intervention is persisted on the monitor.
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.interventionRequired).toBe(true);
    expect(monitor!.interventionReason).toBeTruthy();
    expect(monitor!.nextRunAt).toBeNull();

    // Retries are suspended while intervention is required.
    expect(await retryRows(monitorId)).toHaveLength(0);

    // The challenge page was requested exactly once: no solving, no evasion,
    // no hammering.
    expect(fixtures.hits["/product/local-captcha"]).toBe(1);

    // The scheduler refuses to enqueue it again.
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(0);
    expect(fixtures.hits["/product/local-captcha"]).toBe(1);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 6 — session expiry
// ---------------------------------------------------------------------------
describe("scenario 6 — session expiry", () => {
  it("fails with SESSION_EXPIRED when a bound session expires after binding", async () => {
    const session = await createSessionViaApi();
    const { monitorId, executionId } = await queueMonitor({
      path: "/product/json-ld",
      sessionId: session.sessionId,
    });

    // The session expires after the monitor was created and bound.
    await harness.pool.query("update browser_sessions set expires_at = now() - interval '1 hour' where session_id = $1", [
      session.sessionId,
    ]);

    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("SESSION_EXPIRED");
    // The execution still records which session it was bound to.
    expect(row.session_id).toBe(session.sessionId);
    expect(row.price).toBeNull();

    // Monitor and session records remain associated.
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.sessionId).toBe(session.sessionId);
    expect(monitor!.interventionRequired).toBe(true);
    expect(monitor!.nextRunAt).toBeNull();

    // The scheduler suspends it while the hold is active.
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    const tick = await harness.scheduler.tick();
    expect(tick.enqueued).toBe(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 7 — browser timeout
// ---------------------------------------------------------------------------
describe("scenario 7 — browser navigation timeout", () => {
  it("classifies a page that never finishes as NAVIGATION_TIMEOUT, releases the lease and schedules bounded backoff", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/never-responds" });
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("NAVIGATION_TIMEOUT");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    // The execution terminated and released its lease: it is not left active.
    expect(row.lease_owner).toBeNull();
    expect(row.finished_at).not.toBeNull();

    // A timeout is transient: exactly one retry, scheduled in the future, and
    // never claimable before that time.
    const retries = await retryRows(monitorId);
    expect(retries).toHaveLength(1);
    expect(retries[0]!.attempt).toBe(1);
    expect(retries[0]!.available_at.getTime()).toBeGreaterThan(Date.now());

    const claimedEarly = await harness.executions.claimDue(10, "worker-early", 120, new Date());
    expect(claimedEarly).toHaveLength(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 8 — network interruption
// ---------------------------------------------------------------------------
describe("scenario 8 — network interruption", () => {
  it("classifies a dropped connection as a network failure and schedules a bounded retry", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/connection-reset" });
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("NETWORK_ERROR");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    expect(row.lease_owner).toBeNull();

    // Transient: one retry, in the future, bounded by the configured maximum.
    const retries = await retryRows(monitorId);
    expect(retries).toHaveLength(1);
    const delayMs = retries[0]!.available_at.getTime() - Date.now();
    expect(delayMs).toBeGreaterThan(0);
    expect(delayMs).toBeLessThanOrEqual(65_000);
  }, 120_000);

  it("classifies a response that dies mid-body as a network failure, not a price", async () => {
    const { executionId } = await queueMonitor({ path: "/product/interrupted-response" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(["NETWORK_ERROR", "NAVIGATION_TIMEOUT"]).toContain(row.error_code);
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 9 — Chromium crash and recovery
// ---------------------------------------------------------------------------
describe("scenario 9 — Chromium crash and recovery", () => {
  it("detects a browser crash, does not leave the execution active, and recovers on the next run", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/never-responds" });

    const tickPromise = harness.executor.tick();
    const browser = await harness.browser.ensureBrowser();
    await new Promise((resolve) => setTimeout(resolve, 900));
    const session = await browser.newBrowserCDPSession();
    void session.send("Browser.crash").catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    const outcome = await tickPromise;
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("BROWSER_UNAVAILABLE");
    // The execution is not left running and its lease is released.
    expect(row.lease_owner).toBeNull();
    expect(row.finished_at).not.toBeNull();

    // No duplicate is created for the same monitor.
    const active = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status in ('queued','running')",
      [monitorId],
    );
    expect(Number(active.rows[0]!.count)).toBeLessThanOrEqual(1);

    // A fresh browser is launched for the next execution and the pipeline works.
    const recovered = await queueMonitor({ path: "/product/json-ld", productId: "p5-recovered" });
    const recoveredOutcome = await harness.executor.tick();
    expect(recoveredOutcome.succeeded).toBe(1);
    const recoveredRow = await executionRow(recovered.executionId);
    expect(recoveredRow.status).toBe("success");
    expect(Number(recoveredRow.price)).toBe(549);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Scenario 10 — product information extraction
// ---------------------------------------------------------------------------
describe("scenario 10 — product information extraction", () => {
  it("persists title, price, currency, availability and product URL for a complete product page", async () => {
    const { executionId } = await queueMonitor({ path: "/product/json-ld" });
    await harness.executor.tick();

    const observation = await harness.observations.findByExecution(executionId);
    expect(observation).not.toBeNull();
    expect(observation!.price).toBe(549);
    expect(observation!.currency).toBe("AUD");
    expect(observation!.availability).toBe("In stock");
    expect(observation!.productTitle).toContain("Sony WH-1000XM6");
    expect(observation!.sourceUrl).toBe(fixtures.page("/product/json-ld"));
    expect(observation!.confidence).toBeGreaterThan(0.5);
    expect(observation!.extractionMethod).toBeTruthy();
  }, 120_000);

  it("records out-of-stock availability alongside the price", async () => {
    const { executionId } = await queueMonitor({ path: "/product/out-of-stock" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(799);
    expect(row.availability).toBe("Out of stock");
  }, 120_000);

  it("distinguishes an extraction failure from a navigation failure", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/missing-price" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    // The page loaded fine — this is an extraction failure, not a transport one.
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("PRICE_NOT_FOUND");
    expect(row.http_status).toBe(200);
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    expect(row.error_code).not.toBe("NAVIGATION_TIMEOUT");
    expect(row.error_code).not.toBe("NETWORK_ERROR");
    // Extraction failures are transient, so one bounded retry exists.
    expect(await retryRows(monitorId)).toHaveLength(1);
  }, 120_000);

  it("handles malformed structured data without inventing a price", async () => {
    const { executionId } = await queueMonitor({ path: "/product/malformed-json-ld" });
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(["PRICE_NOT_FOUND", "PRICE_INVALID"]).toContain(row.error_code);
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 11 — intervention lifecycle
// ---------------------------------------------------------------------------
describe("scenario 11 — intervention lifecycle", () => {
  it("exposes the intervention through the API and keeps the monitor held with no duplicate work", async () => {
    const { monitorId, executionId } = await queueMonitor({ path: "/product/local-captcha" });
    await harness.executor.tick();
    expect((await executionRow(executionId)).error_code).toBe("CAPTCHA_REQUIRED");

    // The API reports the intervention state.
    const response = await harness.app.inject({
      method: "GET",
      url: `/api/v1/monitors/${monitorId}`,
      headers: OWNER_HEADERS(),
    });
    expect(response.statusCode).toBe(200);
    const monitor = response.json() as { interventionRequired: boolean; interventionReason: string | null; nextRunAt: string | null };
    expect(monitor.interventionRequired).toBe(true);
    expect(monitor.interventionReason).toBeTruthy();
    expect(monitor.nextRunAt).toBeNull();

    // Repeated scheduler passes create nothing: no duplicate execution, no retry.
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    const first = await harness.scheduler.tick();
    const second = await harness.scheduler.tick();
    expect(first.enqueued).toBe(0);
    expect(second.enqueued).toBe(0);

    const executions = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1",
      [monitorId],
    );
    expect(Number(executions.rows[0]!.count)).toBe(1);
    expect(await retryRows(monitorId)).toHaveLength(0);

    // The hold remains until an authorised recovery action happens.
    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Scenario 12 — session renewal and resumed execution
// ---------------------------------------------------------------------------
describe("scenario 12 — session renewal and resumed execution", () => {
  it("clears the intervention after a session renewal, resumes the monitor and succeeds without duplicating", async () => {
    // The session is established against a readable page, so it starts healthy
    // and can legitimately be bound. The challenge arrives during a *monitor*
    // run, which is the condition this scenario is about.
    const session = await createSessionViaApi();
    const { monitorId, executionId } = await queueMonitor({
      path: "/product/local-captcha",
      sessionId: session.sessionId,
    });

    await harness.executor.tick();
    expect((await executionRow(executionId)).error_code).toBe("CAPTCHA_REQUIRED");
    const held = await harness.monitors.findById(monitorId);
    expect(held!.interventionRequired).toBe(true);

    // The human clears the challenge; the session is renewed through the API.
    await harness.pool.query("update monitor_jobs set url = $2 where id = $1", [
      monitorId,
      fixtures.page("/product/json-ld"),
    ]);
    const renewed = await harness.app.inject({
      method: "POST",
      url: `/api/v1/sessions/${session.sessionId}/renew`,
      headers: OWNER_HEADERS(),
      payload: { reason: "challenge cleared by the owner" },
    });
    expect(renewed.statusCode).toBe(200);

    // The next scheduler pass clears the hold and hands the monitor back.
    const resumed = await harness.scheduler.tick();
    expect(resumed.resumed).toBe(1);
    const cleared = await harness.monitors.findById(monitorId);
    expect(cleared!.interventionRequired).toBe(false);
    expect(cleared!.nextRunAt).not.toBeNull();

    // At most one active execution while it comes back, then a successful run.
    const activeBefore = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status in ('queued','running')",
      [monitorId],
    );
    expect(Number(activeBefore.rows[0]!.count)).toBeLessThanOrEqual(1);

    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    await harness.scheduler.tick();
    await harness.executor.tick();

    const latest = await harness.pool.query<{ id: string; status: string; price: string | null }>(
      "select id, status, price from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
      [monitorId],
    );
    expect(latest.rows[0]!.status).toBe("success");
    expect(Number(latest.rows[0]!.price)).toBe(549);

    // History is retained: the original challenge failure is still there.
    const history = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and error_code = 'CAPTCHA_REQUIRED'",
      [monitorId],
    );
    expect(Number(history.rows[0]!.count)).toBe(1);

    // No two active executions for the monitor.
    const activeAfter = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1 and status in ('queued','running')",
      [monitorId],
    );
    expect(Number(activeAfter.rows[0]!.count)).toBeLessThanOrEqual(1);
  }, 180_000);
});
