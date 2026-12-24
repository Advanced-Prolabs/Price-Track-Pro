import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { startFixtureServer, type FixtureServer } from "../helpers/fixture-server.js";

/**
 * Destination policy, transport failures and the browser lifecycle, exercised
 * against the REAL Chromium engine.
 *
 * This file runs with a stricter network policy than the happy-path suite:
 * the cloud metadata range is explicitly blocked and the navigation budget is
 * short, so a redirect or subresource that reaches a prohibited address is
 * refused and a page that never answers times out quickly.
 */

let harness: Harness;
let fixtures: FixtureServer;

beforeAll(async () => {
  harness = await createHarness({
    env: {
      BLOCKED_CIDRS: "169.254.169.254/32",
      BROWSER_NAVIGATION_TIMEOUT_MS: "5000",
    },
  });
  fixtures = await startFixtureServer();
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

interface RunResult {
  monitorId: string;
  executionId: string;
}

async function registerAndQueue(url: string, currency = "AUD"): Promise<RunResult> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: harness.authHeaders,
    payload: {
      productId: "restriction-product",
      productName: "Restriction product",
      url,
      frequencySeconds: 300,
      currency,
      callbackUrl: fixtures.page("/webhooks/price-track"),
    },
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
    throw new Error(`scheduler did not enqueue an execution: ${JSON.stringify(scheduled)}`);
  }
  const queued = await harness.pool.query<{ id: string }>(
    "select id from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
    [monitorId],
  );
  return { monitorId, executionId: queued.rows[0]!.id };
}

async function executionRow(executionId: string) {
  const result = await harness.pool.query<{
    status: string;
    price: string | null;
    currency: string | null;
    extraction_method: string | null;
    confidence: string | null;
    error_code: string | null;
    http_status: number | null;
    observation_id: string | null;
    diagnostics: Record<string, unknown>;
  }>(
    `select status, price, currency, extraction_method, confidence, error_code, http_status,
            observation_id, diagnostics
       from monitor_executions where id = $1`,
    [executionId],
  );
  return result.rows[0]!;
}

async function retryCount(monitorId: string): Promise<number> {
  const result = await harness.pool.query<{ count: string }>(
    "select count(*)::text as count from monitor_executions where monitor_id = $1 and trigger = 'retry'",
    [monitorId],
  );
  return Number(result.rows[0]!.count);
}

describe("destination policy enforcement during navigation", () => {
  it("refuses a redirect to a blocked destination and labels it BLOCKED_REDIRECT", async () => {
    const { monitorId, executionId } = await registerAndQueue(fixtures.page("/redirect/to-blocked"));
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("BLOCKED_REDIRECT");
    expect(row.price).toBeNull();
    expect(row.currency).toBeNull();
    expect(row.observation_id).toBeNull();
    // The prohibited destination is recorded, not just the monitor's own URL.
    const blocked = row.diagnostics.blockedRequests as Array<{ url: string }>;
    expect(blocked.map((entry) => entry.url)).toContain("http://169.254.169.254/latest/meta-data/");
    // A destination-policy refusal is permanent: no retry is queued.
    expect(await retryCount(monitorId)).toBe(0);
    // No observation and no price observation row exist.
    expect(await harness.observations.findByExecution(executionId)).toBeNull();
  }, 120_000);

  it("reads the page but refuses a subresource from a blocked destination", async () => {
    const { executionId } = await registerAndQueue(fixtures.page("/product/blocked-subresource"));
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("success");
    expect(Number(row.price)).toBe(249);
    expect(row.currency).toBe("AUD");
    expect(row.extraction_method).toContain("generic_product_price");
    expect(Number(row.confidence)).toBeGreaterThan(0.5);

    // The blocked image was never fetched; the attempt is recorded for the operator.
    const blocked = row.diagnostics.blockedRequests as Array<{ url: string; reason: string }>;
    expect(blocked.some((entry) => entry.url.includes("169.254.169.254"))).toBe(true);
    expect(blocked[0]!.reason).toMatch(/blocked/i);
  }, 120_000);
});

describe("transport failures are classified, never reported as a price", () => {
  it("reports a navigation timeout for a page that never finishes responding", async () => {
    const { monitorId, executionId } = await registerAndQueue(fixtures.page("/product/never-responds"));
    const outcome = await harness.executor.tick();
    expect(outcome.failed).toBe(1);

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("NAVIGATION_TIMEOUT");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    expect(await harness.observations.findByExecution(executionId)).toBeNull();
    // A timeout is transient, so exactly one backed-off retry is queued.
    expect(await retryCount(monitorId)).toBe(1);
  }, 120_000);

  it("reports a DNS failure for a host that does not resolve", async () => {
    // The API refuses an unresolvable host, so the monitor is created directly to
    // exercise the worker's own classification of a DNS failure.
    const monitor = await harness.monitors.create({
      productId: "dns-product",
      productName: "DNS product",
      url: "http://host-that-does-not-resolve.invalid/product",
      domain: "host-that-does-not-resolve.invalid",
      frequencySeconds: 300,
      currency: "AUD",
      callbackUrl: fixtures.page("/webhooks/price-track"),
      extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [], excludeSelectors: [] },
      metadata: {},
      enabled: true,
      nextRunAt: new Date(Date.now() - 60_000),
    });
    await harness.scheduler.tick();
    const queued = await harness.pool.query<{ id: string }>(
      "select id from monitor_executions where monitor_id = $1 and trigger = 'scheduled' order by created_at desc limit 1",
      [monitor.id],
    );
    const executionId = queued.rows[0]!.id;
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("DNS_FAILURE");
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    expect(await retryCount(monitor.id)).toBe(1);
  }, 120_000);
});

describe("JavaScript that never renders a price", () => {
  it("fails as PRICE_NOT_FOUND and never fabricates a price", async () => {
    const { monitorId, executionId } = await registerAndQueue(fixtures.page("/product/js-render-timeout"));
    await harness.executor.tick();

    const row = await executionRow(executionId);
    expect(row.status).toBe("failed");
    expect(row.error_code).toBe("PRICE_NOT_FOUND");
    expect(row.price).toBeNull();
    expect(row.currency).toBeNull();
    expect(row.extraction_method).toBeNull();
    expect(row.confidence).toBeNull();
    expect(row.observation_id).toBeNull();
    expect(await harness.observations.findByExecution(executionId)).toBeNull();
    expect(await retryCount(monitorId)).toBe(1);
  }, 120_000);
});

describe("browser lifecycle", () => {
  it("reports BROWSER_UNAVAILABLE when Chromium crashes mid-execution, then recovers", async () => {
    const { monitorId, executionId } = await registerAndQueue(fixtures.page("/product/never-responds"));

    // Start the execution, wait until the browser is actually navigating, then
    // crash the browser process out from under it.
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
    expect(row.price).toBeNull();
    expect(row.observation_id).toBeNull();
    // A browser crash is transient: one retry is queued.
    expect(await retryCount(monitorId)).toBe(1);

    // The engine relaunches Chromium on the next execution and the pipeline works.
    const recovered = await registerAndQueue(fixtures.page("/product/json-ld"));
    const recoveredOutcome = await harness.executor.tick();
    expect(recoveredOutcome.succeeded).toBe(1);
    const recoveredRow = await executionRow(recovered.executionId);
    expect(recoveredRow.status).toBe("success");
    expect(Number(recoveredRow.price)).toBe(549);
    expect(recoveredRow.currency).toBe("AUD");
  }, 180_000);
});
