import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";

/**
 * End-to-end execution pipeline with the REAL Chromium engine.
 *
 * Each test registers a monitor against the in-process fixture server, drives
 * the scheduler and executor exactly as the background loops do, and then reads
 * the result back out of PostgreSQL. Nothing here mocks the browser, the
 * extractor or the repositories: a passing test proves the production worker
 * can navigate a page, extract a price and persist a complete result.
 */

let harness: Harness;
let fixtures: FixtureServer;

beforeAll(async () => {
  harness = await createHarness();
  fixtures = await startFixtureServer();
  // Start from an empty database so a previous run (or another suite) cannot
  // leave a due monitor behind and change what the scheduler enqueues.
  await truncateAll(harness.pool);
});

afterEach(async () => {
  await truncateAll(harness.pool);
});

afterAll(async () => {
  await harness.close();
  await fixtures.close();
  await harness.pool.end();
});

interface ExecuteOptions {
  path: string;
  currency?: string;
  productName?: string;
  /** Extra extraction config merged into the monitor. */
  extraction?: Record<string, unknown>;
}

/**
 * Registers a monitor for a fixture path, makes it due, and runs one complete
 * scheduler + executor pass. Returns the persisted execution id.
 */
async function runFixture(options: ExecuteOptions): Promise<{
  monitorId: string;
  executionId: string;
  outcome: { claimed: number; succeeded: number; ambiguous: number; failed: number; cancelled: number };
}> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: harness.authHeaders,
    payload: {
      productId: "fixture-product",
      productName: options.productName ?? "Fixture product",
      url: fixtures.page(options.path),
      frequencySeconds: 300,
      currency: options.currency ?? "AUD",
      callbackUrl: fixtures.page("/webhooks/price-track"),
      ...(options.extraction ? { extraction: options.extraction } : {}),
    },
  });
  if (response.statusCode !== 201) {
    throw new Error(`monitor registration failed: ${response.statusCode} ${response.body}`);
  }
  const { monitorId } = response.json() as { monitorId: string };

  // Make the monitor due and let the scheduler enqueue one execution.
  await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
    monitorId,
  ]);
  const scheduled = await harness.scheduler.tick();
  if (scheduled.enqueued !== 1) {
    throw new Error(`scheduler did not enqueue an execution: ${JSON.stringify(scheduled)}`);
  }

  // Capture the scheduled execution id BEFORE the executor runs. A transient
  // failure makes the executor insert a brand-new `retry` row with a later
  // created_at, so "latest row for the monitor" is not a reliable identifier.
  const queued = await harness.pool.query<{ id: string }>(
    "select id from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
    [monitorId],
  );
  const executionId = queued.rows[0]!.id;

  const outcome = await harness.executor.tick();
  if (outcome.claimed !== 1) {
    throw new Error(`executor did not claim the execution: ${JSON.stringify(outcome)}`);
  }

  return { monitorId, executionId, outcome };
}

async function executionRow(executionId: string) {
  const result = await harness.pool.query<{
    status: string;
    price: string | null;
    currency: string | null;
    availability: string | null;
    confidence: string | null;
    extraction_method: string | null;
    source_url: string | null;
    error_code: string | null;
    http_status: number | null;
    observation_id: string | null;
    diagnostics: Record<string, unknown>;
  }>(
    `select status, price, currency, availability, confidence, extraction_method, source_url,
            error_code, http_status, observation_id, diagnostics
       from monitor_executions where id = $1`,
    [executionId],
  );
  return result.rows[0]!;
}

describe("successful extraction through the real browser", () => {
  it("extracts a JSON-LD Product/Offer price and persists the whole result", async () => {
    const { monitorId, executionId, outcome } = await runFixture({ path: "/product/json-ld" });
    expect(outcome.succeeded).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(549);
    expect(row.currency).toBe("AUD");
    expect(row.availability).toBe("In stock");
    expect(row.extraction_method).toContain("json_ld");
    expect(row.source_url).toContain("/product/json-ld");
    expect(row.http_status).toBe(200);
    expect(Number(row.confidence)).toBeGreaterThan(0.5);

    // Observation persisted and linked to the execution.
    const obs = await harness.observations.findByExecution(executionId);
    expect(obs).not.toBeNull();
    expect(Number(obs!.price)).toBe(549);
    expect(obs!.currency).toBe("AUD");
    expect(obs!.productId).toBe("fixture-product");
    expect(obs!.observedAt).toBeInstanceOf(Date);
    expect(row.observation_id).toBe(obs!.id);

    // A durable outbound event was created for the result.
    const events = await harness.events.findByExecution(executionId);
    expect(events).toHaveLength(1);
    const payload = events[0]!.payload as Record<string, unknown>;
    expect(payload.status).toBe("success");
    expect(payload.monitorId).toBe(monitorId);
    expect(payload.executionId).toBe(executionId);

    // The monitor's own outcome was recorded.
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.lastStatus).toBe("success");
    expect(monitor!.lastErrorCode).toBeNull();
    expect(monitor!.consecutiveFailures).toBe(0);
  }, 120_000);

  it("extracts a visible selling price when there is no structured data", async () => {
    const { executionId } = await runFixture({ path: "/product/rrp-sale" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(1199);
    expect(row.currency).toBe("AUD");
    expect(row.availability).toBe("In stock");
  }, 120_000);

  it("handles thousands separators and a former price", async () => {
    const { executionId } = await runFixture({ path: "/product/thousands" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(6299.5);
    expect(row.currency).toBe("AUD");

    const obs = await harness.observations.findByExecution(executionId);
    expect(obs!.rrp).toBe(8499);
  }, 120_000);

  it("reads a microdata-only page", async () => {
    const { executionId } = await runFixture({ path: "/product/microdata" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(3299);
    expect(row.extraction_method).toContain("microdata");
  }, 120_000);

  it("uses lowPrice for an AggregateOffer", async () => {
    const { executionId } = await runFixture({ path: "/product/aggregate" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(799);
  }, 120_000);

  it("extracts an out-of-stock product with its price and availability", async () => {
    const { executionId } = await runFixture({ path: "/product/out-of-stock" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(799);
    expect(row.availability).toBe("Out of stock");
  }, 120_000);

  it("extracts from configured selectors and honours excluded regions", async () => {
    const { executionId } = await runFixture({
      path: "/product/selector-only",
      extraction: {
        method: "selectors",
        priceSelectors: [".my-price"],
        availabilitySelectors: [".my-stock"],
        excludeSelectors: [".related-products"],
      },
    });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(129);
    expect(row.availability).toBe("In stock");
  }, 120_000);

  it("extracts a price rendered by client-side JavaScript", async () => {
    const { executionId } = await runFixture({ path: "/product/js-rendered" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(249.95);
    expect(row.currency).toBe("AUD");
  }, 120_000);
});

describe("prices that must never be reported as the selling price", () => {
  it("fails cleanly when only a delivery fee and instalments are present", async () => {
    const { executionId } = await runFixture({ path: "/product/delivery-only" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("PRICE_NOT_FOUND");
    expect(row.price).toBeNull();
    // No observation is written for a failure.
    expect(await harness.observations.findByExecution(executionId)).toBeNull();
  }, 120_000);

  it("fails cleanly when the product has no price markup", async () => {
    const { executionId } = await runFixture({ path: "/product/missing-price" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("PRICE_NOT_FOUND");
    expect(row.price).toBeNull();
  }, 120_000);

  it("fails cleanly on malformed JSON-LD with no visible price", async () => {
    const { executionId } = await runFixture({ path: "/product/malformed-json-ld" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("PRICE_NOT_FOUND");
  }, 120_000);

  it("treats an empty JS application shell as an empty page, not a product", async () => {
    const { executionId } = await runFixture({ path: "/product/empty" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(["PAGE_EMPTY", "PRICE_NOT_FOUND"]).toContain(row.error_code);
    expect(row.price).toBeNull();
  }, 120_000);

  it("reports ambiguity rather than guessing when two prices are equally credible", async () => {
    const { executionId } = await runFixture({ path: "/product/ambiguous" });
    const row = await executionRow(executionId);
    expect(["ambiguous", "failed"]).toContain(row.status);
    if (row.status === "ambiguous") {
      expect(row.error_code).toBe("PRICE_AMBIGUOUS");
      expect(row.price).toBeNull();
    } else {
      expect(["PRICE_AMBIGUOUS", "PRICE_NOT_FOUND"]).toContain(row.error_code);
    }
  }, 120_000);

  it("rejects a USD page for an AUD monitor with a currency mismatch", async () => {
    const { executionId } = await runFixture({ path: "/product/usd", currency: "AUD" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("CURRENCY_MISMATCH");
    expect(row.price).toBeNull();
  }, 120_000);

  it("accepts a USD page for a USD monitor", async () => {
    const { executionId } = await runFixture({ path: "/product/usd", currency: "USD" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(149.99);
    expect(row.currency).toBe("USD");
  }, 120_000);
});

describe("access restrictions and transport failures", () => {
  it("reports a 403 access-denied page as ACCESS_RESTRICTED", async () => {
    const { executionId } = await runFixture({ path: "/product/access-denied" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("ACCESS_RESTRICTED");
    expect(row.http_status).toBe(403);
  }, 120_000);

  it("reports a 404 page as NOT_FOUND", async () => {
    const { executionId } = await runFixture({ path: "/product/not-found" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("NOT_FOUND");
  }, 120_000);

  it("reports a 429 page as RATE_LIMITED", async () => {
    const { executionId } = await runFixture({ path: "/product/rate-limited" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("RATE_LIMITED");
  }, 120_000);

  it("reports a 503 page as HTTP_ERROR", async () => {
    const { executionId } = await runFixture({ path: "/product/server-error" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("HTTP_ERROR");
    expect(row.http_status).toBe(503);
  }, 120_000);

  it("reports a CAPTCHA challenge as CAPTCHA_REQUIRED without attempting to bypass it", async () => {
    const { executionId } = await runFixture({ path: "/product/captcha" });
    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("CAPTCHA_REQUIRED");
    expect(row.price).toBeNull();
  }, 120_000);

  it("reports an unreachable destination as a network failure, not a price", async () => {
    // Port 1 on loopback refuses connections.
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/monitors",
      headers: harness.authHeaders,
      payload: {
        productId: "unreachable-product",
        productName: "Unreachable",
        url: "http://127.0.0.1:1/product",
        frequencySeconds: 300,
        currency: "AUD",
        callbackUrl: fixtures.page("/webhooks/price-track"),
      },
    });
    expect(response.statusCode).toBe(201);
    const { monitorId } = response.json() as { monitorId: string };
    await harness.pool.query("update monitor_jobs set next_run_at = now() - interval '1 minute' where id = $1", [
      monitorId,
    ]);
    await harness.scheduler.tick();
    await harness.executor.tick();

    const rows = await harness.pool.query<{
      id: string;
      status: string;
      error_code: string | null;
      price: string | null;
    }>(
      "select id, status, error_code, price from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
      [monitorId],
    );
    expect(rows.rows[0]!.status).toBe("failed");
    expect(["NETWORK_ERROR", "NAVIGATION_TIMEOUT"]).toContain(rows.rows[0]!.error_code);
    expect(rows.rows[0]!.price).toBeNull();
  }, 120_000);
});

describe("restricted pages do not cause retry storms", () => {
  it("does not enqueue a retry for a permanent access restriction", async () => {
    const { monitorId, executionId } = await runFixture({ path: "/product/access-denied" });
    const row = await executionRow(executionId);
    expect(row.error_code).toBe("ACCESS_RESTRICTED");

    // A permanent error is not retried: no second execution exists.
    const executions = await harness.executions.listForMonitor(monitorId);
    expect(executions.filter((execution) => execution.trigger === "retry")).toHaveLength(0);

    // Consecutive failures were counted so an operator can see it.
    const monitor = await harness.monitors.findById(monitorId);
    expect(monitor!.consecutiveFailures).toBe(1);
    expect(monitor!.lastErrorCode).toBe("ACCESS_RESTRICTED");
  }, 120_000);

  it("enqueues one backed-off retry for a transient rate-limit refusal", async () => {
    const { monitorId } = await runFixture({ path: "/product/rate-limited" });

    const retries = await harness.pool.query<{ attempt: number; available_at: Date; status: string }>(
      "select attempt, available_at, status from monitor_executions where monitor_id = $1 and trigger = 'retry'",
      [monitorId],
    );
    expect(retries.rowCount).toBe(1);
    expect(retries.rows[0]!.attempt).toBe(1);
    expect(retries.rows[0]!.available_at.getTime()).toBeGreaterThan(Date.now());
    expect(retries.rows[0]!.status).toBe("queued");
  }, 120_000);
});
