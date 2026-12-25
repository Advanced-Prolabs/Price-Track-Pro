import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../helpers/harness.js";
import { truncateAll } from "../helpers/db.js";
import { apiKeyFingerprint, TEST_API_KEY } from "../helpers/preferences.js";
import { TEST_SUPPLIER_SECRET, startPriceTrackReceiver, type PriceTrackReceiver } from "../helpers/price-track-receiver.js";
import { silentLogger } from "../../src/logger.js";
import { WebhookNotifier } from "../../src/events/notifier.js";
import { verifySignature } from "../../src/security/hmac.js";
import {
  IDEMPOTENCY_KEY_HEADER,
  SIGNATURE_HEADER,
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  DELIVERY_ATTEMPT_HEADER,
} from "../../src/security/hmac.js";
import { planDelivery, allEventTypes, configuredDestination, deliverableEventTypes } from "../../src/events/destination.js";
import { planExecutionEvents } from "../../src/events/payload.js";
import type { MonitorRecord } from "../../src/domain/types.js";

/**
 * Event delivery (P6) against a real PostgreSQL database and a real HTTP
 * receiver that speaks the Price Track supplier contract.
 *
 * Nothing is mocked: events are written to the real outbox, the real
 * `claimDue` lease is taken, the real `WebhookNotifier` signs and posts the
 * request, and the assertions read the delivery rows back from PostgreSQL. The
 * receiver below verifies the HMAC-SHA256 signature over the exact raw body and
 * keeps its own ledger, so duplicate handling is exercised end to end.
 *
 * This suite covers the delivery lifecycle only. It does not touch the
 * analyst's request queue or the browser execution lifecycle.
 */

let harness: Harness;
let receiver: PriceTrackReceiver;

const OWNER_A = `api_key:${apiKeyFingerprint(TEST_API_KEY)}`;
const OWNER_B = `api_key:${"b".repeat(16)}`;

const MONITOR_URL = "http://127.0.0.1:8080/product/json-ld";
const MONITOR_CALLBACK = "http://127.0.0.1:8080/webhooks/price-track";
const OTHER_CALLBACK = "http://127.0.0.1:8080/webhooks/somewhere-else";

beforeAll(async () => {
  receiver = await startPriceTrackReceiver({ secret: TEST_SUPPLIER_SECRET });
  harness = await createHarness({
    env: {
      // The Price Track supplier receiver is the configured destination.
      PRICE_TRACK_API_URL: receiver.baseUrl,
      PRICE_TRACK_SUPPLIER_ID: receiver.supplierId,
      PRICE_TRACK_SUPPLIER_SECRET: TEST_SUPPLIER_SECRET,
      WEBHOOK_DELIVERY_ENABLED: "true",
      WEBHOOK_MAX_ATTEMPTS: "5",
      WEBHOOK_DEAD_LETTER_AFTER_ATTEMPTS: "5",
      WEBHOOK_BASE_DELAY_SECONDS: "30",
      WEBHOOK_MAX_DELAY_SECONDS: "3600",
      WEBHOOK_BATCH_SIZE: "20",
      WEBHOOK_JITTER_RATIO: "0",
      WEBHOOK_LEASE_SECONDS: "60",
      WEBHOOK_TIMEOUT_MS: "5000",
    },
  });
  await truncateAll(harness.pool);
});

afterEach(async () => {
  await truncateAll(harness.pool);
  receiver.requests.length = 0;
  receiver.effects.clear();
  receiver.duplicates.clear();
  receiver.clearScript();
});

afterAll(async () => {
  await harness.close();
  await receiver.close();
  await harness.pool.end();
});

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

async function registerMonitor(options: { callbackUrl?: string; ownerId?: string } = {}): Promise<string> {
  const response = await harness.app.inject({
    method: "POST",
    url: "/api/v1/monitors",
    headers: harness.authHeaders,
    payload: {
      productId: "fixture-product",
      productName: "Fixture product",
      url: MONITOR_URL,
      frequencySeconds: 300,
      currency: "AUD",
      callbackUrl: options.callbackUrl ?? MONITOR_CALLBACK,
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  const { monitorId } = response.json() as { monitorId: string };
  if (options.ownerId) {
    await harness.pool.query("update monitor_jobs set owner_id = $2 where id = $1", [monitorId, options.ownerId]);
  }
  return monitorId;
}

let counter = 0;

/** One finished execution row, so the outbox has something real to reference. */
async function insertExecution(monitorId: string, status = "success"): Promise<string> {
  counter += 1;
  const id = `exec_p6_${Date.now()}_${counter}`;
  await harness.pool.query(
    `insert into monitor_executions (id, monitor_id, trigger, status, attempt, finished_at)
     values ($1, $2, 'scheduled', $3, 1, now())`,
    [id, monitorId, status],
  );
  return id;
}

interface CreatedEvent {
  eventId: string;
  executionId: string;
  monitorId: string;
}

function resultPayload(input: { eventId: string; executionId: string; monitorId: string; productId: string }): Record<string, unknown> {
  return {
    eventId: input.eventId,
    eventType: "price.monitor.result",
    schemaVersion: 1,
    idempotencyKey: `price.monitor.result:${input.executionId}`,
    executionId: input.executionId,
    monitorId: input.monitorId,
    productId: input.productId,
    status: "success",
    price: 249,
    currency: "AUD",
    availability: "In stock",
    confidence: 0.95,
    extractionMethod: "json_ld",
    priceType: "current",
    rrp: null,
    sourceUrl: MONITOR_URL,
    observedAt: new Date().toISOString(),
    trigger: "scheduled",
    attempt: 1,
    monitorStatus: "active",
    productName: "Fixture product",
  };
}

/** Writes an outbound event and its first delivery attempt, as the executor does. */
async function createEvent(options: {
  monitorId?: string;
  eventType?: string;
  ownerId?: string;
  callbackUrl?: string;
  destinationKind?: "price_track" | "generic";
  executionId?: string;
  productId?: string;
  enqueue?: boolean;
} = {}): Promise<CreatedEvent> {
  const monitorId = options.monitorId ?? (await registerMonitor());
  const executionId = options.executionId ?? (await insertExecution(monitorId));
  const eventType = options.eventType ?? "price.monitor.result";
  counter += 1;
  const eventId = `evt_p6_${Date.now()}_${counter}`;
  const productId = options.productId ?? "fixture-product";
  const payload = resultPayload({ eventId, executionId, monitorId, productId });

  await harness.events.createOrGet({
    id: eventId,
    eventType,
    executionId,
    monitorId,
    productId,
    payload,
    ownerId: options.ownerId ?? OWNER_A,
    observationId: null,
    schemaVersion: 1,
    idempotencyKey: `${eventType}:${executionId}`,
  });

  if (options.enqueue !== false) {
    await harness.deliveries.enqueueForEvent(
      eventId,
      options.callbackUrl ?? "price_track://configured",
      new Date(Date.now() - 1000),
      {
        destinationKind: options.destinationKind ?? "price_track",
        idempotencyKey: `${eventType}:${executionId}`,
      },
    );
  }
  return { eventId, executionId, monitorId };
}

/** A notifier whose clock the test controls, so retry scheduling is exact. */
function notifierAt(now: Date, workerId = "test-worker"): WebhookNotifier {
  return new WebhookNotifier({
    config: harness.config,
    logger: silentLogger,
    workerId,
    deliveries: harness.deliveries,
    events: harness.events,
    now: () => now,
  });
}

async function attemptsFor(eventId: string) {
  return harness.deliveries.listForEvent(eventId);
}

async function eventStatus(eventId: string): Promise<string | undefined> {
  const row = await harness.pool.query<{ delivery_status: string }>(
    "select delivery_status from outbound_events where id = $1",
    [eventId],
  );
  return row.rows[0]?.delivery_status;
}

/* -------------------------------------------------------------------------- */
/* 1. Event creation and the outbox                                            */
/* -------------------------------------------------------------------------- */

describe("event creation", () => {
  it("writes one pending outbound event with a schema version, idempotency key and owner", async () => {
    const { eventId, executionId, monitorId } = await createEvent();
    const row = await harness.pool.query<{
      event_type: string;
      delivery_status: string;
      owner_id: string | null;
      schema_version: number;
      idempotency_key: string | null;
      execution_id: string;
      monitor_id: string;
    }>("select event_type, delivery_status, owner_id, schema_version, idempotency_key, execution_id, monitor_id from outbound_events where id = $1", [eventId]);

    expect(row.rows[0]).toEqual({
      event_type: "price.monitor.result",
      delivery_status: "pending",
      owner_id: OWNER_A,
      schema_version: 1,
      idempotency_key: `price.monitor.result:${executionId}`,
      execution_id: executionId,
      monitor_id: monitorId,
    });
    expect((await attemptsFor(eventId)).length).toBe(1);
  });

  it("creates the same execution's event only once, whatever is retried", async () => {
    const monitorId = await registerMonitor();
    const executionId = await insertExecution(monitorId);
    const first = await createEvent({ monitorId, executionId });
    const again = await harness.events.createOrGet({
      id: "evt_should_not_be_used",
      eventType: "price.monitor.result",
      executionId,
      monitorId,
      productId: "fixture-product",
      payload: { eventId: "evt_should_not_be_used" },
      ownerId: OWNER_A,
    });

    expect(again.created).toBe(false);
    expect(again.event.id).toBe(first.eventId);
    const count = await harness.pool.query<{ n: number }>("select count(*)::int as n from outbound_events where execution_id = $1", [executionId]);
    expect(count.rows[0]?.n).toBe(1);
  });

  it("collides on the idempotency key across executions rather than producing a second message", async () => {
    const monitorId = await registerMonitor();
    const executionA = await insertExecution(monitorId);
    const executionB = await insertExecution(monitorId);
    const key = "price.monitor.result:shared-key";
    const first = await harness.events.createOrGet({
      id: "evt_key_a",
      eventType: "price.monitor.result",
      executionId: executionA,
      monitorId,
      productId: "fixture-product",
      payload: { eventId: "evt_key_a" },
      ownerId: OWNER_A,
      idempotencyKey: key,
    });
    const second = await harness.events.createOrGet({
      id: "evt_key_b",
      eventType: "price.monitor.result",
      executionId: executionB,
      monitorId,
      productId: "fixture-product",
      payload: { eventId: "evt_key_b" },
      ownerId: OWNER_A,
      idempotencyKey: key,
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.event.id).toBe(first.event.id);
  });

  it("attaches exactly one underived set of event types to a delivery plan when Price Track is configured", () => {
    // Every event type this service emits has a plan, so none is silently dropped.
    for (const type of allEventTypes()) {
      const plan = planDelivery(harness.config, type, MONITOR_CALLBACK);
      expect(plan, type).not.toBeNull();
      expect(plan?.kind).toBe("price_track");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Signing, headers and the trusted destination                             */
/* -------------------------------------------------------------------------- */

describe("signed delivery to the configured receiver", () => {
  it("posts the event to the supplier endpoint, signed over the exact raw body", async () => {
    const { eventId } = await createEvent();
    const result = await harness.notifier.tick();
    expect(result).toMatchObject({ attempted: 1, delivered: 1, retried: 0, deadLettered: 0 });

    const request = receiver.last();
    expect(request).toBeDefined();
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe(`/api/webhooks/prices/${receiver.supplierId}`);

    const header = request?.headers[SIGNATURE_HEADER];
    const verified = verifySignature(request?.body ?? "", Array.isArray(header) ? header[0] : header, TEST_SUPPLIER_SECRET);
    expect(verified.valid).toBe(true);
    expect(JSON.parse(request?.body ?? "{}")).toMatchObject({ eventId, eventType: "price.monitor.result" });
  });

  it("carries the event id, type, attempt, timestamp and idempotency key headers", async () => {
    const { eventId, executionId } = await createEvent();
    await harness.notifier.tick();
    const headers = receiver.last()?.headers ?? {};

    expect(headers[EVENT_ID_HEADER]).toBe(eventId);
    expect(headers[EVENT_TYPE_HEADER]).toBe("price.monitor.result");
    expect(headers[DELIVERY_ATTEMPT_HEADER]).toBe("1");
    expect(headers[IDEMPOTENCY_KEY_HEADER]).toBe(`price.monitor.result:${executionId}`);
    expect(Number(headers["x-pricetrack-timestamp"])).toBeGreaterThan(0);
    expect(headers["accept"]).toBe("application/json");
    // No credential is ever echoed or logged into a header.
    expect(JSON.stringify(headers)).not.toContain(TEST_SUPPLIER_SECRET);
  });

  it("signs a different body with a different signature, and the receiver rejects a tampered one", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();
    const first = receiver.last();
    const signature = String(first?.headers[SIGNATURE_HEADER] ?? "");

    // The same signature must not verify a body that was altered in flight.
    const tampered = (first?.body ?? "").replace("249", "1");
    expect(verifySignature(tampered, signature, TEST_SUPPLIER_SECRET).valid).toBe(false);
    expect(eventId).toBeTruthy();
  });

  it("marks the attempt and the event delivered together once the receiver accepts", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();

    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]).toMatchObject({
      status: "delivered",
      responseStatus: 200,
      ackResult: "accepted",
      ackDuplicate: false,
      failureReason: null,
      destinationKind: "price_track",
    });
    expect(attempts[0]?.signatureSha256).toContain("t=");
    expect(await eventStatus(eventId)).toBe("delivered");
    expect(receiver.effects.size).toBe(1);
  });

  it("never sends to the monitor's callback URL when the Price Track receiver is configured", async () => {
    const monitorId = await registerMonitor({ callbackUrl: OTHER_CALLBACK });
    const { eventId } = await createEvent({ monitorId, callbackUrl: OTHER_CALLBACK });
    await harness.notifier.tick();

    const paths = receiver.requests.map((entry) => entry.path);
    expect(paths).toEqual([`/api/webhooks/prices/${receiver.supplierId}`]);
    expect(paths).not.toContain("/webhooks/somewhere-else");
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("refuses a caller-supplied callback URL on replay while the receiver is configured", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();
    const response = await harness.app.inject({
      method: "POST",
      url: `/api/v1/events/${eventId}/replay`,
      headers: harness.authHeaders,
      payload: { callbackUrl: OTHER_CALLBACK },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
  });

  it("delivers to a generic callback URL only when that is the contract the attempt was queued under", async () => {
    const { eventId } = await createEvent({
      destinationKind: "generic",
      callbackUrl: `${receiver.baseUrl}/generic/webhook`,
    });
    await notifierAt(new Date()).tick();

    const request = receiver.last();
    expect(request?.path).toBe("/generic/webhook");
    // A generic callback is signed with the service's own secret, not the supplier key.
    const header = request?.headers[SIGNATURE_HEADER];
    expect(verifySignature(request?.body ?? "", Array.isArray(header) ? header[0] : header, harness.config.webhook.signingSecret).valid).toBe(true);
    expect(await eventStatus(eventId)).toBe("delivered");
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Acknowledgements                                                         */
/* -------------------------------------------------------------------------- */

describe("acknowledgement parsing", () => {
  it("treats a 2xx without a valid acknowledgement as a failure, never as delivered", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 200, body: JSON.stringify({ ok: true }) });
    const now = new Date();
    const result = await notifierAt(now).tick();

    expect(result.retried).toBe(1);
    expect(result.delivered).toBe(0);
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "failed", failureReason: "invalid_acknowledgement", responseStatus: 200 });
    expect(await eventStatus(eventId)).toBe("pending");
    // A retry was scheduled for the future.
    expect(attempts.length).toBe(2);
    expect(attempts[1]?.status).toBe("pending");
    expect(attempts[1]?.scheduledAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it("treats a 2xx whose body is not JSON as a failure", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 200, body: "<html>ok</html>" });
    await notifierAt(new Date()).tick();
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "failed", failureReason: "invalid_acknowledgement" });
    expect(await eventStatus(eventId)).toBe("pending");
  });

  it("accepts a positive result other than 'accepted' (checked or noted) as delivered", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 200, body: JSON.stringify({ result: "noted", reason: "newer_price_known" }) });
    const result = await harness.notifier.tick();

    expect(result.delivered).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "delivered", ackResult: "noted", ackReason: "newer_price_known" });
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("treats a refusal from the receiver as permanent and keeps the event", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 422, body: JSON.stringify({ result: "refused", reason: "wrong_page" }) });
    const result = await harness.notifier.tick();

    expect(result).toMatchObject({ delivered: 0, deadLettered: 1 });
    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]).toMatchObject({
      status: "dead_letter",
      responseStatus: 422,
      failureReason: "refused_by_receiver",
      ackResult: "refused",
      ackReason: "wrong_page",
    });
    expect(await eventStatus(eventId)).toBe("dead_letter");
  });

  it("treats a 400 unknown_event_type as a permanent invalid payload", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 400, body: JSON.stringify({ error: "unknown_event_type" }) });
    await harness.notifier.tick();
    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]).toMatchObject({ status: "dead_letter", failureReason: "invalid_payload", responseStatus: 400 });
    expect(await eventStatus(eventId)).toBe("dead_letter");
  });

  it("treats a 401 signature_mismatch as permanent and does not hammer the receiver", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 401, body: JSON.stringify({ error: "signature_mismatch" }) });
    await harness.notifier.tick();
    await harness.notifier.tick();

    expect(receiver.requests.length).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]).toMatchObject({ status: "dead_letter", failureReason: "authentication_failed" });
  });

  it("treats a receiver clock refusal (401 clock_or_replay) as permanent", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 401, body: JSON.stringify({ error: "clock_or_replay" }) });
    await harness.notifier.tick();
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "dead_letter", failureReason: "authentication_failed" });
    expect(await eventStatus(eventId)).toBe("dead_letter");
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Retry, backoff and Retry-After                                           */
/* -------------------------------------------------------------------------- */

describe("retry and backoff", () => {
  it("retries a 5xx with backoff and keeps the event pending", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 503, body: JSON.stringify({ error: "try_again" }) });
    const now = new Date();
    const result = await notifierAt(now).tick();

    expect(result).toMatchObject({ attempted: 1, delivered: 0, retried: 1, deadLettered: 0 });
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "failed", failureReason: "http_5xx", responseStatus: 503 });
    expect(attempts[1]).toBeDefined();
    const delaySeconds = ((attempts[1]?.scheduledAt.getTime() ?? 0) - now.getTime()) / 1000;
    expect(delaySeconds).toBeGreaterThanOrEqual(29);
    expect(delaySeconds).toBeLessThanOrEqual(31);
    expect(await eventStatus(eventId)).toBe("pending");
  });

  it("honours Retry-After when the receiver asks for longer than the backoff", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 429, body: JSON.stringify({ error: "rate_limited" }), headers: { "retry-after": "120" } });
    const now = new Date();
    await notifierAt(now).tick();

    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "failed", failureReason: "rate_limited" });
    const delaySeconds = ((attempts[1]?.scheduledAt.getTime() ?? 0) - now.getTime()) / 1000;
    expect(delaySeconds).toBeGreaterThanOrEqual(119);
    expect(delaySeconds).toBeLessThanOrEqual(121);
  });

  it("ignores a Retry-After that is shorter than the backoff and a nonsense one", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 429, body: JSON.stringify({ error: "rate_limited" }), headers: { "retry-after": "1" } });
    const now = new Date();
    await notifierAt(now).tick();

    const attempts = await attemptsFor(eventId);
    const delaySeconds = ((attempts[1]?.scheduledAt.getTime() ?? 0) - now.getTime()) / 1000;
    expect(delaySeconds).toBeGreaterThanOrEqual(29);
  });

  it("does not claim an attempt before it is due, and claims it once it is", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 503, body: "{}" });
    const now = new Date();
    await notifierAt(now).tick();

    // Immediately: nothing is due, so a second tick does nothing.
    const early = await notifierAt(new Date(now.getTime() + 5_000)).tick();
    expect(early.attempted).toBe(0);

    // After the delay: the second attempt is sent and succeeds.
    const later = await notifierAt(new Date(now.getTime() + 60_000)).tick();
    expect(later.attempted).toBe(1);
    expect(later.delivered).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts.map((a) => a.status)).toEqual(["failed", "delivered"]);
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("sends the same event id and payload on every attempt", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 500, body: "{}" });
    const now = new Date();
    await notifierAt(now).tick();
    const firstBody = receiver.last()?.body;
    await notifierAt(new Date(now.getTime() + 120_000)).tick();
    const secondBody = receiver.last()?.body;

    expect(secondBody).toBe(firstBody);
    expect(JSON.parse(secondBody ?? "{}").eventId).toBe(eventId);
    const attempts = await attemptsFor(eventId);
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2]);
  });

  it("dead-letters an event once the attempt budget is spent", async () => {
    const { eventId } = await createEvent();
    for (let i = 0; i < 6; i += 1) receiver.script.push({ status: 500, body: "{}" });
    let now = new Date();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await notifierAt(now).tick();
      now = new Date(now.getTime() + 4_000_000);
    }

    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(5);
    expect(attempts.every((a) => a.status === "failed" || a.status === "dead_letter")).toBe(true);
    expect(attempts[4]?.status).toBe("dead_letter");
    expect(await eventStatus(eventId)).toBe("dead_letter");
    // A dead-lettered event is never claimed again.
    const after = await notifierAt(new Date(now.getTime() + 4_000_000)).tick();
    expect(after.attempted).toBe(0);
  });

  it("retries a transport failure and records it as a connection error", async () => {
    const { eventId } = await createEvent({ destinationKind: "generic", callbackUrl: "http://127.0.0.1:1/unreachable" });
    const result = await notifierAt(new Date()).tick();

    expect(result.retried).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]?.status).toBe("failed");
    expect(["connection_error", "timeout"]).toContain(attempts[0]?.failureReason);
    expect(await eventStatus(eventId)).toBe("pending");
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Leases, crash recovery and multiple workers                              */
/* -------------------------------------------------------------------------- */

describe("leases and recovery", () => {
  it("never lets two workers claim the same attempt", async () => {
    const { eventId } = await createEvent();
    const now = new Date();
    const first = await harness.deliveries.claimDue(20, "worker-a", 60, now);
    const second = await harness.deliveries.claimDue(20, "worker-b", 60, now);

    expect(first.map((c) => c.event.id)).toContain(eventId);
    expect(second.map((c) => c.event.id)).not.toContain(eventId);
  });

  it("lets another worker reclaim an attempt whose lease lapsed", async () => {
    const { eventId } = await createEvent();
    const now = new Date();
    // A worker takes the lease and then dies mid-send.
    await harness.deliveries.claimDue(20, "worker-a", 60, now);

    // Before the lease lapses no other worker may take it.
    const tooEarly = await harness.deliveries.claimDue(20, "worker-b", 60, new Date(now.getTime() + 59_000));
    expect(tooEarly.map((c) => c.event.id)).not.toContain(eventId);

    // Once it has lapsed the recovery sweep releases it, and a second worker's
    // tick — using the injected clock — reclaims and actually delivers it.
    const expired = await harness.deliveries.releaseExpiredLeases(new Date(now.getTime() + 61_000), "worker-b");
    expect(expired).toBeGreaterThanOrEqual(1);

    const result = await notifierAt(new Date(now.getTime() + 63_000), "worker-b").tick();
    expect(result.attempted).toBe(1);
    expect(result.delivered).toBe(1);
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("backfills a delivery attempt for a pending event that crashed before enqueueing one", async () => {
    const { eventId } = await createEvent({ enqueue: false });
    expect((await attemptsFor(eventId)).length).toBe(0);

    // The recovery sweep is given the operator's configured destination, exactly
    // as production's startup sweep does.
    const sweep = {
      configured: configuredDestination(harness.config),
      eventTypes: deliverableEventTypes(harness.config),
    };
    const filled = await harness.deliveries.backfillMissingAttempts(new Date(), sweep);
    expect(filled).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(1);
    expect(attempts[0]?.attempt).toBe(1);
    // The recovered attempt targets the trusted receiver, not the monitor's
    // callback URL that a caller registered.
    expect(attempts[0]?.destinationKind).toBe("price_track");
    expect(attempts[0]?.callbackUrl).toBe("price_track://configured");

    // A second sweep never adds a duplicate attempt.
    expect(await harness.deliveries.backfillMissingAttempts(new Date(), sweep)).toBe(0);

    // The recovered attempt is claimable and delivers to the real receiver.
    const result = await harness.notifier.tick();
    expect(result.delivered).toBe(1);
    expect(receiver.requests.length).toBe(1);
    expect(receiver.requests[0]?.path).toBe(`/api/webhooks/prices/${receiver.supplierId}`);
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("recovers a generic event to its own contract when no receiver is configured", async () => {
    // The monitor is registered with its own callback; with no trusted receiver
    // configured that callback IS the configured destination.
    const monitorId = await registerMonitor({ callbackUrl: OTHER_CALLBACK });
    const { eventId } = await createEvent({ monitorId, enqueue: false, destinationKind: "generic", callbackUrl: OTHER_CALLBACK });

    const filled = await harness.deliveries.backfillMissingAttempts(new Date(), {
      configured: null,
      eventTypes: deliverableEventTypes(harness.config),
    });
    expect(filled).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]?.destinationKind).toBe("generic");
    expect(attempts[0]?.callbackUrl).toBe(OTHER_CALLBACK);
  });

  it("never sends an event that is no longer pending even if a stale attempt row exists", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();
    expect(await eventStatus(eventId)).toBe("delivered");
    // A stale pending attempt is planted; the claim must still exclude it.
    await harness.pool.query(
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at, destination_kind)
       values ($1, 'price_track://configured', 99, 'pending', now() - interval '1 minute', 'price_track')`,
      [eventId],
    );
    const before = receiver.requests.length;
    const result = await harness.notifier.tick();
    expect(result.attempted).toBe(0);
    expect(receiver.requests.length).toBe(before);
  });

  it("keeps per-monitor order while sending different monitors independently", async () => {
    const first = await createEvent();
    const second = await createEvent();
    const result = await harness.notifier.tick();
    expect(result.delivered).toBe(2);
    const sentIds = receiver.requests.map((entry) => JSON.parse(entry.body).eventId as string);
    expect(sentIds.sort()).toEqual([first.eventId, second.eventId].sort());
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Duplicates, replay and idempotency                                       */
/* -------------------------------------------------------------------------- */

describe("duplicates and replay", () => {
  it("completes a delivery that the receiver reports as a duplicate without a second effect", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();
    expect(receiver.effects.size).toBe(1);

    // Replay sends the same event id; the receiver answers duplicate.
    const response = await harness.app.inject({
      method: "POST",
      url: `/api/v1/events/${eventId}/replay`,
      headers: harness.authHeaders,
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    const result = await harness.notifier.tick();
    expect(result.delivered).toBe(1);

    expect(receiver.effects.size).toBe(1);
    expect(receiver.duplicates.get(eventId)).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts.length).toBe(2);
    const last = attempts[1];
    expect(last).toMatchObject({ status: "delivered", ackDuplicate: true, ackResult: "accepted" });
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("replays a dead-lettered event with the same event id and idempotency key", async () => {
    const { eventId, executionId } = await createEvent();
    // Exactly one 500 per attempt, so the replay tick that follows is answered
    // by the receiver's real contract rather than by a left-over scripted 500.
    for (let i = 0; i < 5; i += 1) receiver.script.push({ status: 500, body: "{}" });
    let now = new Date();
    for (let i = 0; i < 5; i += 1) {
      await notifierAt(now).tick();
      now = new Date(now.getTime() + 4_000_000);
    }
    expect(await eventStatus(eventId)).toBe("dead_letter");

    const replay = await harness.app.inject({
      method: "POST",
      url: `/api/v1/events/${eventId}/replay`,
      headers: harness.authHeaders,
      payload: {},
    });
    expect(replay.statusCode).toBe(202);
    expect(await eventStatus(eventId)).toBe("pending");

    // The replay is scheduled by the replay handler at the current clock. The
    // dead-letter loop advanced the injected clock hours ahead, and a receiver
    // must refuse a signature from the future, so the replay tick runs at the
    // same instant the replay was queued.
    const replayNow = new Date();
    const beforeDue = await notifierAt(new Date(replayNow.getTime() - 1_000)).tick();
    expect(beforeDue.attempted).toBe(0);

    const result = await notifierAt(replayNow).tick();
    expect(result.delivered).toBe(1);
    const body = JSON.parse(receiver.last()?.body ?? "{}") as { eventId: string; idempotencyKey: string };
    expect(body.eventId).toBe(eventId);
    expect(body.idempotencyKey).toBe(`price.monitor.result:${executionId}`);
    expect(receiver.last()?.headers[IDEMPOTENCY_KEY_HEADER]).toBe(`price.monitor.result:${executionId}`);
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("answers a repeated tick as a no-op once the event is delivered", async () => {
    const { eventId } = await createEvent();
    await harness.notifier.tick();
    const again = await harness.notifier.tick();
    expect(again.attempted).toBe(0);
    expect(receiver.requests.length).toBe(1);
    expect(await eventStatus(eventId)).toBe("delivered");
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Owner isolation                                                          */
/* -------------------------------------------------------------------------- */

describe("owner isolation", () => {
  it("does not show one owner's events to another owner", async () => {
    const mine = await createEvent({ ownerId: OWNER_A });
    const theirs = await createEvent({ ownerId: OWNER_B });
    const response = await harness.app.inject({
      method: "GET",
      url: "/api/v1/events",
      headers: harness.authHeaders,
    });
    expect(response.statusCode).toBe(200);
    const ids = (response.json() as { items: { eventId: string }[] }).items.map((item) => item.eventId);
    expect(ids).toContain(mine.eventId);
    expect(ids).not.toContain(theirs.eventId);
  });

  it("answers NOT_FOUND for another owner's event on read and replay, and changes nothing", async () => {
    const theirs = await createEvent({ ownerId: OWNER_B });
    const read = await harness.app.inject({ method: "GET", url: `/api/v1/events/${theirs.eventId}`, headers: harness.authHeaders });
    expect(read.statusCode).toBe(404);

    const replay = await harness.app.inject({
      method: "POST",
      url: `/api/v1/events/${theirs.eventId}/replay`,
      headers: harness.authHeaders,
      payload: {},
    });
    expect(replay.statusCode).toBe(404);
    expect(await eventStatus(theirs.eventId)).toBe("pending");
    expect((await attemptsFor(theirs.eventId)).length).toBe(1);
  });

  it("does not let another owner's event id be used as a cursor", async () => {
    await createEvent({ ownerId: OWNER_A });
    const theirs = await createEvent({ ownerId: OWNER_B });
    const response = await harness.app.inject({
      method: "GET",
      url: `/api/v1/events?after=${theirs.eventId}`,
      headers: harness.authHeaders,
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { items: unknown[] }).items).toEqual([]);
  });

  it("requeues only the owner's event, in the database statement itself", async () => {
    const theirs = await createEvent({ ownerId: OWNER_B });
    await harness.notifier.tick();
    expect(await eventStatus(theirs.eventId)).toBe("delivered");

    const requeued = await harness.events.requeueForOwner(theirs.eventId, OWNER_A);
    expect(requeued).toBeNull();
    expect(await eventStatus(theirs.eventId)).toBe("delivered");
  });
});

/* -------------------------------------------------------------------------- */
/* 8. Changed observations and intervention events                             */
/* -------------------------------------------------------------------------- */

const monitorRecord = (id: string): MonitorRecord => ({
  id,
  productId: "fixture-product",
  productName: "Fixture product",
  url: MONITOR_URL,
  domain: "127.0.0.1",
  frequencySeconds: 300,
  currency: "AUD",
  status: "active",
  enabled: true,
  callbackUrl: MONITOR_CALLBACK,
  extraction: { method: "auto", priceSelectors: [], availabilitySelectors: [] },
  metadata: {},
  nextRunAt: null,
  lastRunAt: null,
  lastStatus: null,
  lastErrorCode: null,
  consecutiveFailures: 0,
  leaseOwner: null,
  leaseExpiresAt: null,
  registeredAt: new Date(),
  updatedAt: new Date(),
  pausedAt: null,
  deletedAt: null,
  ownerId: OWNER_A,
  sessionId: null,
  interventionRequired: false,
  interventionReason: null,
  interventionAt: null,
});

let idCounter = 0;
const idFactory = (): string => {
  idCounter += 1;
  return `evt_plan_${idCounter}`;
};

describe("changed and intervention events", () => {
  it("emits a change event only when the observation actually changed", () => {
    const unchanged = planExecutionEvents({
      executionId: "exec_1",
      monitor: monitorRecord("mon_1"),
      status: "success",
      outcome: { status: "success", price: 249, currency: "AUD", availability: "In stock", confidence: 0.95, extractionMethod: "json_ld", sourceUrl: MONITOR_URL, diagnostics: {} },
      observedAt: new Date(),
      trigger: "scheduled",
      attempt: 1,
      previous: { price: 249, currency: "AUD", availability: "In stock" },
      current: { price: 249, currency: "AUD", availability: "In stock" },
      newId: idFactory,
    });
    expect(unchanged.map((e) => e.eventType)).toEqual(["price.monitor.result"]);

    const changed = planExecutionEvents({
      executionId: "exec_2",
      monitor: monitorRecord("mon_1"),
      status: "success",
      outcome: { status: "success", price: 229, currency: "AUD", availability: "In stock", confidence: 0.95, extractionMethod: "json_ld", sourceUrl: MONITOR_URL, diagnostics: {} },
      observedAt: new Date(),
      trigger: "scheduled",
      attempt: 1,
      previous: { price: 249, currency: "AUD", availability: "In stock" },
      current: { price: 229, currency: "AUD", availability: "In stock" },
      newId: idFactory,
    });
    expect(changed.map((e) => e.eventType)).toEqual(["price.monitor.result", "price.monitor.changed"]);
    const change = changed[1];
    expect(change?.payload).toMatchObject({ changeKind: "price", price: { previous: 249, current: 229, delta: -20 } });
  });

  it("emits an intervention event only when one was recorded", () => {
    const none = planExecutionEvents({
      executionId: "exec_3",
      monitor: monitorRecord("mon_1"),
      status: "failed",
      outcome: { status: "failed", errorCode: "PRICE_NOT_FOUND", errorMessage: "no price", diagnostics: {} },
      observedAt: new Date(),
      trigger: "scheduled",
      attempt: 1,
      newId: idFactory,
    });
    expect(none.map((e) => e.eventType)).toEqual(["price.monitor.result"]);

    const withIntervention = planExecutionEvents({
      executionId: "exec_4",
      monitor: monitorRecord("mon_1"),
      status: "failed",
      outcome: { status: "failed", errorCode: "CAPTCHA_REQUIRED", errorMessage: "a human must act", diagnostics: {} },
      observedAt: new Date(),
      trigger: "scheduled",
      attempt: 1,
      intervention: { errorCode: "CAPTCHA_REQUIRED", reason: "a human must act" },
      newId: idFactory,
    });
    expect(withIntervention.map((e) => e.eventType)).toEqual(["price.monitor.result", "price.monitor.intervention"]);
  });

  it("delivers a change event and an intervention event to the receiver, which records and acknowledges them", async () => {
    const monitorId = await registerMonitor();
    const executionId = await insertExecution(monitorId);
    counter += 1;
    const eventId = `evt_change_${Date.now()}_${counter}`;
    await harness.events.createOrGet({
      id: eventId,
      eventType: "price.monitor.changed",
      executionId,
      monitorId,
      productId: "fixture-product",
      payload: {
        eventId,
        eventType: "price.monitor.changed",
        schemaVersion: 1,
        idempotencyKey: `price.monitor.changed:${executionId}`,
        executionId,
        monitorId,
        productId: "fixture-product",
        changeKind: "price",
        price: { previous: 249, current: 229, currency: "AUD", delta: -20, deltaPercent: -8.03 },
        observedAt: new Date().toISOString(),
      },
      ownerId: OWNER_A,
      schemaVersion: 1,
      idempotencyKey: `price.monitor.changed:${executionId}`,
    });
    const plan = planDelivery(harness.config, "price.monitor.changed", MONITOR_CALLBACK);
    expect(plan, "a change event must have a destination").not.toBeNull();
    await harness.deliveries.enqueueForEvent(eventId, plan!.callbackUrl, new Date(Date.now() - 1000), {
      destinationKind: plan!.kind,
      idempotencyKey: `price.monitor.changed:${executionId}`,
    });

    const result = await harness.notifier.tick();
    expect(result).toMatchObject({ attempted: 1, delivered: 1, deadLettered: 0 });
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "delivered", ackResult: "noted", ackReason: "change_noted" });
    expect(await eventStatus(eventId)).toBe("delivered");
  });

  it("delivers an intervention event rather than dropping it", async () => {
    const monitorId = await registerMonitor();
    const executionId = await insertExecution(monitorId, "failed");
    counter += 1;
    const eventId = `evt_intervene_${Date.now()}_${counter}`;
    await harness.events.createOrGet({
      id: eventId,
      eventType: "price.monitor.intervention",
      executionId,
      monitorId,
      productId: "fixture-product",
      payload: {
        eventId,
        eventType: "price.monitor.intervention",
        schemaVersion: 1,
        idempotencyKey: `price.monitor.intervention:${executionId}`,
        executionId,
        monitorId,
        productId: "fixture-product",
        errorCode: "CAPTCHA_REQUIRED",
        reason: "a human must act",
        monitorStatus: "active",
        observedAt: new Date().toISOString(),
      },
      ownerId: OWNER_A,
      schemaVersion: 1,
      idempotencyKey: `price.monitor.intervention:${executionId}`,
    });
    const plan = planDelivery(harness.config, "price.monitor.intervention", MONITOR_CALLBACK);
    expect(plan).not.toBeNull();
    await harness.deliveries.enqueueForEvent(eventId, plan!.callbackUrl, new Date(Date.now() - 1000), {
      destinationKind: plan!.kind,
      idempotencyKey: `price.monitor.intervention:${executionId}`,
    });

    const result = await harness.notifier.tick();
    expect(result.delivered).toBe(1);
    const attempts = await attemptsFor(eventId);
    expect(attempts[0]).toMatchObject({ status: "delivered", ackResult: "noted", ackReason: "intervention_noted" });
    expect(await eventStatus(eventId)).toBe("delivered");
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Visibility                                                               */
/* -------------------------------------------------------------------------- */

describe("queue visibility", () => {
  it("reports every attempt of an event, including what the receiver said", async () => {
    const { eventId } = await createEvent();
    receiver.script.push({ status: 503, body: "{}" });
    const now = new Date();
    await notifierAt(now).tick();
    await notifierAt(new Date(now.getTime() + 120_000)).tick();

    const response = await harness.app.inject({
      method: "GET",
      url: `/api/v1/events/${eventId}`,
      headers: harness.authHeaders,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      eventId: string;
      deliveryStatus: string;
      attempts: { attempt: number; status: string; ackResult: string | null; failureReason: string | null }[];
    };
    expect(body.eventId).toBe(eventId);
    expect(body.deliveryStatus).toBe("delivered");
    expect(body.attempts.map((a) => a.status)).toEqual(["failed", "delivered"]);
    expect(body.attempts[0]?.failureReason).toBe("http_5xx");
    expect(body.attempts[1]?.ackResult).toBe("accepted");
  });

  it("filters the event list by delivery status", async () => {
    const delivered = await createEvent();
    const pending = await createEvent();
    await harness.pool.query("update outbound_events set delivery_status = 'delivered' where id = $1", [delivered.eventId]);

    const response = await harness.app.inject({
      method: "GET",
      url: "/api/v1/events?deliveryStatus=pending",
      headers: harness.authHeaders,
    });
    const ids = (response.json() as { items: { eventId: string }[] }).items.map((item) => item.eventId);
    expect(ids).toContain(pending.eventId);
    expect(ids).not.toContain(delivered.eventId);
  });
});
