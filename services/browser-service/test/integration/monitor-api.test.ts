import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll, waitFor } from "../helpers/db.js";

/**
 * Monitor API against a real PostgreSQL database.
 *
 * The Fastify app is built exactly as main.ts builds it and every request goes
 * through the real onRequest auth hook, validation schema, repository and
 * transaction. Assertions read the database directly to prove persistence, not
 * just the response shape.
 */

let harness: Harness;

beforeAll(async () => {
  harness = await createHarness();
});

afterEach(async () => {
  await truncateAll(harness.pool);
});

afterAll(async () => {
  await harness.close();
  await harness.pool.end();
});

function registerBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    productId: "product-1",
    productName: "Sony WH-1000XM6",
    url: "http://127.0.0.1:8080/product/json-ld",
    frequencySeconds: 300,
    currency: "AUD",
    callbackUrl: "http://127.0.0.1:8080/webhooks/price-track",
    ...overrides,
  };
}

async function register(overrides: Record<string, unknown> = {}) {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: harness.authHeaders,
    payload: registerBody(overrides),
  });
  return response;
}

describe("monitor registration and persistence", () => {
  it("registers a monitor and returns a unique id with a schedule", async () => {
    const first = await register();
    expect(first.statusCode).toBe(201);

    const body = first.json() as {
      monitorId: string;
      status: string;
      productId: string;
      acceptedFrequencySeconds: number;
      nextRunAt: string;
      domain: string;
      currency: string;
    };
    expect(body.monitorId).toMatch(/^mon_/);
    expect(body.status).toBe("active");
    expect(body.productId).toBe("product-1");
    expect(body.acceptedFrequencySeconds).toBe(300);
    expect(body.domain).toBe("127.0.0.1");
    expect(body.currency).toBe("AUD");
    expect(Number.isNaN(Date.parse(body.nextRunAt))).toBe(false);
    expect(first.headers.location).toBe(`/api/v1/monitors/${body.monitorId}`);

    // A second registration gets a distinct id.
    const second = await register();
    expect(second.statusCode).toBe(201);
    expect((second.json() as { monitorId: string }).monitorId).not.toBe(body.monitorId);
  });

  it("persists the monitor in PostgreSQL with a scheduled job", async () => {
    const response = await register();
    const { monitorId } = response.json() as { monitorId: string };

    const row = await harness.pool.query<{
      status: string;
      frequency_seconds: number;
      next_run_at: Date | null;
      product_id: string;
    }>("select status, frequency_seconds, next_run_at, product_id from monitor_jobs where id = $1", [monitorId]);

    expect(row.rowCount).toBe(1);
    expect(row.rows[0]!.status).toBe("active");
    expect(row.rows[0]!.frequency_seconds).toBe(300);
    expect(row.rows[0]!.product_id).toBe("product-1");
    expect(row.rows[0]!.next_run_at).not.toBeNull();
  });

  it("retrieves a registered monitor", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };

    const fetched = await harness.app.inject({
      method: "GET",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
    });
    expect(fetched.statusCode).toBe(200);
    const body = fetched.json() as { monitorId: string; url: string; status: string; frequencySeconds: number };
    expect(body.monitorId).toBe(monitorId);
    expect(body.url).toBe("http://127.0.0.1:8080/product/json-ld");
    expect(body.status).toBe("active");
    expect(body.frequencySeconds).toBe(300);
  });

  it("returns 404 for an unknown monitor", async () => {
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/v1/monitors/mon_does_not_exist",
      headers: harness.authHeaders,
    });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe("NOT_FOUND_RESOURCE");
  });

  it("lists monitors, filters by productId and reports status totals", async () => {
    await register({ productId: "product-a" });
    await register({ productId: "product-b" });
    await register({ productId: "product-a" });

    const all = await harness.app.inject({
      method: "GET",
      url: "/api/v1/monitors",
      headers: harness.authHeaders,
    });
    expect(all.statusCode).toBe(200);
    const allBody = all.json() as { items: unknown[]; count: number; totals: { active: number } };
    expect(allBody.count).toBe(3);
    expect(allBody.totals.active).toBe(3);

    const filtered = await harness.app.inject({
      method: "GET",
      url: "/api/v1/monitors?productId=product-a",
      headers: harness.authHeaders,
    });
    expect((filtered.json() as { count: number }).count).toBe(2);
  });

  it("rejects an invalid registration with a machine-readable error", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/v1/monitors",
      headers: harness.authHeaders,
      payload: { productId: "p", url: "not-a-url", frequencySeconds: 300, callbackUrl: "http://127.0.0.1/hook" },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toMatch(/url/);
  });

  it("rejects a frequency below the configured minimum", async () => {
    const response = await register({ frequencySeconds: 5 });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/at least 60/);
  });

  it("rejects a frequency above the configured maximum", async () => {
    const response = await register({ frequencySeconds: 999_999_999 });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/must not exceed/);
  });

  it("rejects an unsupported currency", async () => {
    const response = await register({ currency: "XYZ" });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/currency/);
  });
});

describe("monitor updates", () => {
  it("updates the polling frequency and re-bases the schedule", async () => {
    const created = await register({ frequencySeconds: 300 });
    const { monitorId } = created.json() as { monitorId: string };

    const before = await harness.pool.query<{ next_run_at: Date }>(
      "select next_run_at from monitor_jobs where id = $1",
      [monitorId],
    );

    const patched = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
      payload: { frequencySeconds: 900 },
    });
    expect(patched.statusCode).toBe(200);
    const body = patched.json() as { frequencySeconds: number; nextRunAt: string };
    expect(body.frequencySeconds).toBe(900);

    const after = await harness.pool.query<{ frequency_seconds: number; next_run_at: Date }>(
      "select frequency_seconds, next_run_at from monitor_jobs where id = $1",
      [monitorId],
    );
    expect(after.rows[0]!.frequency_seconds).toBe(900);
    // The new schedule is roughly 900s ahead of now, i.e. later than the old one.
    expect(after.rows[0]!.next_run_at.getTime()).toBeGreaterThan(before.rows[0]!.next_run_at.getTime());
  });

  it("rejects an empty patch", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
      payload: {},
    });
    expect(response.statusCode).toBe(400);
  });

  it("updates the callback url", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    const response = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
      payload: { callbackUrl: "http://127.0.0.1:9999/webhooks/other" },
    });
    expect(response.statusCode).toBe(200);
    const row = await harness.pool.query<{ callback_url: string }>(
      "select callback_url from monitor_jobs where id = $1",
      [monitorId],
    );
    expect(row.rows[0]!.callback_url).toBe("http://127.0.0.1:9999/webhooks/other");
  });
});

describe("pause, resume and deletion", () => {
  it("pauses a monitor: status persisted and schedule cleared", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };

    const paused = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/pause`,
      headers: harness.authHeaders,
    });
    expect(paused.statusCode).toBe(200);
    expect((paused.json() as { status: string }).status).toBe("paused");

    const row = await harness.pool.query<{ status: string; next_run_at: Date | null; paused_at: Date | null }>(
      "select status, next_run_at, paused_at from monitor_jobs where id = $1",
      [monitorId],
    );
    expect(row.rows[0]!.status).toBe("paused");
    expect(row.rows[0]!.next_run_at).toBeNull();
    expect(row.rows[0]!.paused_at).not.toBeNull();
  });

  it("pausing is idempotent", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    await harness.app.inject({ method: "POST", url: `/api/v1/monitors/${monitorId}/pause`, headers: harness.authHeaders });
    const again = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/pause`,
      headers: harness.authHeaders,
    });
    expect(again.statusCode).toBe(200);
    expect((again.json() as { alreadyPaused: boolean }).alreadyPaused).toBe(true);
  });

  it("resumes a paused monitor and gives it a schedule again", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    await harness.app.inject({ method: "POST", url: `/api/v1/monitors/${monitorId}/pause`, headers: harness.authHeaders });

    const resumed = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/resume`,
      headers: harness.authHeaders,
    });
    expect(resumed.statusCode).toBe(200);
    const body = resumed.json() as { status: string; nextRunAt: string | null };
    expect(body.status).toBe("active");
    expect(body.nextRunAt).not.toBeNull();

    const row = await harness.pool.query<{ status: string; next_run_at: Date | null }>(
      "select status, next_run_at from monitor_jobs where id = $1",
      [monitorId],
    );
    expect(row.rows[0]!.status).toBe("active");
    expect(row.rows[0]!.next_run_at).not.toBeNull();
  });

  it("cancels an active execution when the monitor is paused", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    const run = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/run`,
      headers: harness.authHeaders,
    });
    expect(run.statusCode).toBe(202);
    const { executionId } = run.json() as { executionId: string };

    const paused = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/pause`,
      headers: harness.authHeaders,
    });
    expect((paused.json() as { cancelledExecutions: number }).cancelledExecutions).toBe(1);

    const execution = await harness.pool.query<{ status: string; error_code: string }>(
      "select status, error_code from monitor_executions where id = $1",
      [executionId],
    );
    expect(execution.rows[0]!.status).toBe("cancelled");
    expect(execution.rows[0]!.error_code).toBe("MONITOR_PAUSED");
  });

  it("refuses an immediate run while paused", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    await harness.app.inject({ method: "POST", url: `/api/v1/monitors/${monitorId}/pause`, headers: harness.authHeaders });
    const run = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/run`,
      headers: harness.authHeaders,
    });
    expect(run.statusCode).toBe(409);
    expect((run.json() as { error: { code: string } }).error.code).toBe("CONFLICT");
  });

  it("deletes a monitor: schedule removed, row retained as deleted", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };

    const deleted = await harness.app.inject({
      method: "DELETE",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
    });
    expect(deleted.statusCode).toBe(200);
    const body = deleted.json() as { status: string; historyRetained: boolean };
    expect(body.status).toBe("deleted");
    expect(body.historyRetained).toBe(true);

    const row = await harness.pool.query<{ status: string; next_run_at: Date | null; deleted_at: Date | null }>(
      "select status, next_run_at, deleted_at from monitor_jobs where id = $1",
      [monitorId],
    );
    expect(row.rows[0]!.status).toBe("deleted");
    expect(row.rows[0]!.next_run_at).toBeNull();
    expect(row.rows[0]!.deleted_at).not.toBeNull();

    // The default lookup no longer returns it.
    const fetched = await harness.app.inject({
      method: "GET",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
    });
    expect(fetched.statusCode).toBe(404);
  });

  it("deleting twice is idempotent and keeps history", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    await harness.app.inject({ method: "DELETE", url: `/api/v1/monitors/${monitorId}`, headers: harness.authHeaders });
    const again = await harness.app.inject({
      method: "DELETE",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
    });
    expect(again.statusCode).toBe(200);
    expect((again.json() as { alreadyDeleted: boolean }).alreadyDeleted).toBe(true);
  });
});

describe("immediate execution request", () => {
  it("queues an execution and is idempotent while one is active", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };

    const first = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/run`,
      headers: harness.authHeaders,
    });
    expect(first.statusCode).toBe(202);
    const firstBody = first.json() as { executionId: string; status: string; queued: boolean; duplicateOf: string | null };
    expect(firstBody.status).toBe("queued");
    expect(firstBody.queued).toBe(true);
    expect(firstBody.duplicateOf).toBeNull();

    const second = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/run`,
      headers: harness.authHeaders,
    });
    expect(second.statusCode).toBe(202);
    const secondBody = second.json() as { executionId: string; queued: boolean; duplicateOf: string };
    expect(secondBody.queued).toBe(false);
    expect(secondBody.duplicateOf).toBe(firstBody.executionId);

    // Exactly one row exists: the partial unique index and the repository agree.
    const rows = await harness.pool.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where monitor_id = $1",
      [monitorId],
    );
    expect(Number(rows.rows[0]!.count)).toBe(1);
  });

  it("reports a queued execution through the executions endpoint", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };
    const run = await harness.app.inject({
      method: "POST",
      url: `/api/v1/monitors/${monitorId}/run`,
      headers: harness.authHeaders,
    });
    const { executionId } = run.json() as { executionId: string };

    const fetched = await harness.app.inject({
      method: "GET",
      url: `/api/v1/executions/${executionId}`,
      headers: harness.authHeaders,
    });
    expect(fetched.statusCode).toBe(200);
    const body = fetched.json() as { executionId: string; status: string; trigger: string; observation: unknown };
    expect(body.executionId).toBe(executionId);
    expect(body.status).toBe("queued");
    expect(body.trigger).toBe("manual");
    expect(body.observation).toBeNull();
  });
});

describe("audit trail", () => {
  it("records state-changing requests with the key fingerprint, never the key", async () => {
    const created = await register();
    const { monitorId } = created.json() as { monitorId: string };

    // The audit write happens in an async onResponse hook, so it may land a
    // moment after inject() resolves. entity_id is only populated when the
    // route carries an :id param, so a registration is found by its path.
    const row = await waitFor(
      "audit row for POST /api/v1/monitors",
      async () => {
        const result = await harness.pool.query<{
          action: string;
          actor: string;
          status_code: number;
          entity_id: string | null;
        }>(
          `select action, actor, status_code, entity_id from service_audit_logs
            where action = 'POST /api/v1/monitors' order by occurred_at desc limit 1`,
        );
        return result.rows[0] ?? null;
      },
      { timeoutMs: 5000 },
    );

    expect(row.action).toBe("POST /api/v1/monitors");
    expect(row.status_code).toBe(201);
    expect(row.actor).toMatch(/^api_key:[0-9a-f]{16}$/);
    expect(row.actor).not.toContain("test-api-key");

    // A route with an :id param records the entity it mutated.
    const patched = await harness.app.inject({
      method: "PATCH",
      url: `/api/v1/monitors/${monitorId}`,
      headers: harness.authHeaders,
      payload: { frequencySeconds: 600 },
    });
    expect(patched.statusCode).toBe(200);
    const patchedRow = await waitFor(
      "audit row for PATCH /api/v1/monitors/:id",
      async () => {
        const result = await harness.pool.query<{ entity_id: string | null; entity_type: string | null }>(
          `select entity_id, entity_type from service_audit_logs
            where action = 'PATCH /api/v1/monitors/${monitorId}' and entity_id = $1 limit 1`,
          [monitorId],
        );
        return result.rows[0] ?? null;
      },
      { timeoutMs: 5000 },
    );
    expect(patchedRow.entity_id).toBe(monitorId);
    expect(patchedRow.entity_type).toBe("monitor");
  });
});
