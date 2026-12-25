import { describe, expect, it } from "vitest";
import {
  afterFailure, deliveryFailed, deliveryVerdict, emptyResult, ENTERED_BY, eventIdFor, parseTask, PRICE_EVENT_TYPE,
  priceEvent, readTaskAnswer, samePage, signTask, taskOutcome, taskSignatureHeader, verifyTaskSignature,
  TASK_TOLERANCE_SECONDS, type AnalystAnswer, type AnalystTask, type ExtractionResult, type ReadingResponse,
} from "../src/index";

const SECRET = "task-secret-0123456789abcdefghij";
const TASK: AnalystTask = {
  taskId: "11111111-1111-4111-8111-111111111111",
  requestId: "22222222-2222-4222-8222-222222222222",
  url: "https://shop.example/products/lamp?variant=2",
  variantKey: "2",
  saved: null,
  order: ["page", "browser"],
  publicData: null,
  currentCents: 19900,
  patient: false,
  allowBrowser: true,
};
const NOW = 1_800_000_000;
const res = (x: Partial<ExtractionResult> = {}, url = TASK.url) => emptyResult(url, x.status ?? "extraction_failed", x.reason ?? null, x);
const answer = (x: Partial<AnalystAnswer> = {}): AnalystAnswer => ({
  taskId: TASK.taskId, requestId: TASK.requestId, outcome: "confirmed",
  observedAt: new Date(NOW * 1000).toISOString(), observedAtMs: NOW * 1000, sourceUrl: TASK.url,
  httpStatus: 200, retryAfterSeconds: null, priceCents: 24900, currency: "AUD", confidence: 92, method: "browser",
  stock: "in_stock", originalCents: null, reason: null, category: null, retryable: false, browserMs: 1200, channel: "browser",
  observation: "confirmed", ...x,
});

describe("signing a task", () => {
  const body = JSON.stringify({ taskId: TASK.taskId, url: TASK.url });
  it("is the same shape Price Track's receiver has always accepted", () => {
    expect(taskSignatureHeader(SECRET, 1000, body)).toBe(`t=1000,v1=${signTask(SECRET, 1000, body)}`);
    expect(signTask(SECRET, 1000, body)).toMatch(/^[0-9a-f]{64}$/);
    expect(signTask(SECRET, 1000, body)).not.toBe(signTask("another-secret-0123456789abcdefgh", 1000, body));
  });
  it("accepts only a fresh message signed with our own secret over the exact bytes sent", () => {
    const header = taskSignatureHeader(SECRET, NOW, body);
    expect(verifyTaskSignature(SECRET, header, body, NOW)).toEqual({ ok: true });
    expect(verifyTaskSignature(SECRET, header, body, NOW + TASK_TOLERANCE_SECONDS)).toEqual({ ok: true });
    expect(verifyTaskSignature(SECRET, header, `${body} `, NOW)).toEqual({ ok: false, reason: "signature_mismatch" });
    expect(verifyTaskSignature(SECRET, header, body, NOW + TASK_TOLERANCE_SECONDS + 1)).toEqual({ ok: false, reason: "clock_or_replay" });
    expect(verifyTaskSignature(SECRET, header, body, NOW - TASK_TOLERANCE_SECONDS - 1)).toEqual({ ok: false, reason: "clock_or_replay" });
    expect(verifyTaskSignature("another-secret-0123456789abcdefgh", header, body, NOW)).toEqual({ ok: false, reason: "signature_mismatch" });
    expect(verifyTaskSignature(SECRET, undefined, body, NOW)).toEqual({ ok: false, reason: "signature_missing" });
    expect(verifyTaskSignature(SECRET, "v1=deadbeef", body, NOW)).toEqual({ ok: false, reason: "signature_missing" });
    expect(verifyTaskSignature(SECRET, `t=${NOW},v1=zzzz`, body, NOW)).toEqual({ ok: false, reason: "signature_missing" });
  });
});

describe("reading a task", () => {
  it("keeps only what a look needs, and never a callback address", () => {
    const task = parseTask({ ...TASK, callbackUrl: "https://evil.example/hook", notify: "https://evil.example/hook" });
    expect(task).toMatchObject({ taskId: TASK.taskId, requestId: TASK.requestId, url: TASK.url, allowBrowser: true });
    expect(Object.keys(task!)).not.toContain("callbackUrl");
    expect(Object.keys(task!)).not.toContain("notify");
    expect(JSON.stringify(task)).not.toContain("evil.example");
  });
  it("defaults the browser to allowed only when nothing says otherwise, and refuses a task without ids", () => {
    expect(parseTask({ ...TASK, allowBrowser: undefined })!.allowBrowser).toBe(true);
    expect(parseTask({ ...TASK, allowBrowser: false })!.allowBrowser).toBe(false);
    expect(parseTask({ ...TASK, taskId: "not-a-uuid" })).toBeNull();
    expect(parseTask({ ...TASK, requestId: null })).toBeNull();
    expect(parseTask({ ...TASK, url: `https://shop.example/${"a".repeat(2001)}` })).toBeNull();
    expect(parseTask(null)).toBeNull();
    expect(parseTask([])).toBeNull();
    expect(parseTask("{}")).toBeNull();
  });
  it("drops an order it does not know", () => {
    expect(parseTask({ ...TASK, order: ["browser", "carrier_pigeon"] })!.order).toEqual(["browser"]);
    expect(parseTask({ ...TASK, order: [] })!.order).toEqual([]);
    expect(parseTask({ ...TASK, order: "browser" })!.order).toBeNull();
  });
});

describe("what a reading means", () => {
  const r = (result: ExtractionResult, insight?: ReadingResponse["insight"]): ReadingResponse => ({ result, httpStatus: 200, retryAfterSeconds: null, insight });
  const at = new Date(NOW * 1000);
  it("a real price is confirmed, with the time it was read", () => {
    const out = taskOutcome(TASK, r(res({ status: "confirmed", amountCents: 24900, currency: "AUD", method: "browser", confidence: { score: 92, signals: [], agreement: 1, penalties: [] } }), { browserMs: 900, channel: "browser" }), at);
    expect(out).toMatchObject({ outcome: "confirmed", failure: null, observedAt: at.toISOString(), sourceUrl: TASK.url, browserMs: 900, channel: "browser" });
  });
  it("a temporary problem is retried, and a refusal is not", () => {
    expect(taskOutcome(TASK, r(res({ reason: "timeout" })), at).outcome).toBe("retry");
    expect(taskOutcome(TASK, r(res({ reason: "browser_crash" })), at).outcome).toBe("retry");
    expect(taskOutcome(TASK, r(res({ reason: "server_error" })), at).outcome).toBe("retry");
    expect(taskOutcome(TASK, r(res({ status: "blocked", reason: "challenge" })), at).outcome).toBe("unsupported");
    expect(taskOutcome(TASK, r(res({ reason: "robots_disallowed" })), at).outcome).toBe("unsupported");
    expect(taskOutcome(TASK, r(res({ reason: "access_denied" })), at).outcome).toBe("unsupported");
    expect(taskOutcome(TASK, r(res({ reason: "login_required" })), at).outcome).toBe("unsupported");
    expect(taskOutcome(TASK, r(res({ reason: "no_price" })), at).outcome).toBe("failed");
    expect(taskOutcome(TASK, r(res({ reason: "not_found" })), at).outcome).toBe("failed");
  });
  it("a price with no currency, or a status that is not confirmed, is never sent as a price", () => {
    expect(taskOutcome(TASK, r(res({ status: "confirmed", amountCents: 24900, currency: null })), at).outcome).not.toBe("confirmed");
    expect(taskOutcome(TASK, r(res({ status: "probable", amountCents: 24900, currency: "AUD" })), at).outcome).not.toBe("confirmed");
  });
  it("reports the page the reading really ended on", () => {
    const out = taskOutcome(TASK, r(res({}, "https://shop.example/products/lamp?variant=2&utm_source=x")), at);
    expect(out.sourceUrl).toBe("https://shop.example/products/lamp?variant=2&utm_source=x");
  });
});

describe("what the tracker accepts back", () => {
  const good = (x: Record<string, unknown> = {}) => ({
    ...TASK, outcome: "confirmed", observedAt: new Date(NOW * 1000).toISOString(), sourceUrl: TASK.url,
    httpStatus: 200, retryAfterSeconds: null, browserMs: 800, channel: "browser", failure: null,
    result: res({ status: "confirmed", amountCents: 24900, currency: "AUD", method: "browser", stock: "in_stock", confidence: { score: 92, signals: [], agreement: 1, penalties: [] } }),
    ...x,
  });
  const read = (v: unknown) => readTaskAnswer(TASK, v, NOW);
  it("takes a confirmed price that is this page's, in AUD, and sure enough", () => {
    const got = read({ ...good(), taskId: TASK.taskId, requestId: TASK.requestId, failure: { reason: null, category: null, retryable: false } });
    expect(got).toMatchObject({ ok: true, answer: { outcome: "confirmed", priceCents: 24900, currency: "AUD", confidence: 92, method: "browser", stock: "in_stock", channel: "browser", observation: "confirmed" } });
  });
  it("refuses an answer for another task", () => {
    expect(read({ ...good(), taskId: undefined, requestId: TASK.requestId, failure: undefined })).toEqual({ ok: false, reason: "task_mismatch" });
    expect(read({ ...good(), taskId: TASK.taskId, requestId: "33333333-3333-4333-8333-333333333333", failure: undefined })).toEqual({ ok: false, reason: "task_mismatch" });
  });
  it("refuses a missing, unknown or nonsensical answer", () => {
    expect(read(null)).toEqual({ ok: false, reason: "not_object" });
    expect(read([])).toEqual({ ok: false, reason: "not_object" });
    expect(read({ ...good(), outcome: "great", failure: undefined })).toEqual({ ok: false, reason: "bad_outcome" });
    expect(read({ ...good(), failure: undefined, result: null })).toEqual({ ok: false, reason: "bad_result" });
    expect(read({ ...good(), failure: undefined, sourceUrl: undefined })).toEqual({ ok: false, reason: "wrong_page" });
  });
  it("refuses a reading from the future or from hours ago", () => {
    expect(read({ ...good(), failure: undefined, observedAt: new Date((NOW + 400) * 1000).toISOString() })).toEqual({ ok: false, reason: "bad_time" });
    expect(read({ ...good(), failure: undefined, observedAt: new Date((NOW - 7 * 3600) * 1000).toISOString() })).toEqual({ ok: false, reason: "bad_time" });
    expect(read({ ...good(), failure: undefined, observedAt: "yesterday" })).toEqual({ ok: false, reason: "bad_time" });
    expect(read({ ...good(), failure: undefined, observedAt: new Date((NOW - 5 * 3600) * 1000).toISOString() }).ok).toBe(true);
  });
  it("refuses a price from a different page, a price of nothing, and a price not in Australian dollars", () => {
    expect(read({ ...good(), failure: undefined, sourceUrl: "https://other.example/products/lamp" })).toEqual({ ok: false, reason: "wrong_page" });
    expect(read({ ...good(), failure: undefined, sourceUrl: "http://shop.example/products/lamp?variant=2" })).toEqual({ ok: false, reason: "wrong_page" });
    expect(read({ ...good(), failure: undefined, sourceUrl: "https://shop.example/products/lamp" })).toEqual({ ok: false, reason: "wrong_page" });
    for (const cents of [0, -100, 1.5, 100_000_001, null, "24900"] as unknown[]) {
      const result = res({ status: "confirmed", currency: "AUD", confidence: { score: 92, signals: [], agreement: 1, penalties: [] } });
      result.amountCents = cents as number | null;
      expect(read({ ...good(), failure: undefined, result })).toEqual({ ok: false, reason: "bad_price" });
    }
    expect(read({ ...good(), failure: undefined, result: res({ status: "confirmed", amountCents: 24900, currency: "USD", confidence: { score: 92, signals: [], agreement: 1, penalties: [] } }) })).toEqual({ ok: false, reason: "not_aud" });
    expect(read({ ...good(), failure: undefined, result: res({ status: "confirmed", amountCents: 24900, currency: null, confidence: { score: 92, signals: [], agreement: 1, penalties: [] } }) })).toEqual({ ok: false, reason: "not_aud" });
  });
  it("refuses a price the reader is not sure of", () => {
    expect(read({ ...good(), failure: undefined, result: res({ status: "confirmed", amountCents: 24900, currency: "AUD", confidence: { score: 59, signals: [], agreement: 1, penalties: [] } }) })).toEqual({ ok: false, reason: "low_confidence" });
    expect(read({ ...good(), failure: undefined, result: res({ status: "confirmed", amountCents: 24900, currency: "AUD", confidence: { score: 60, signals: [], agreement: 1, penalties: [] } }) }).ok).toBe(true);
  });
  it("keeps a failure as a failure, with no price attached", () => {
    const got = read({ ...good(), outcome: "failed", failure: undefined, result: res({ reason: "no_price", confidence: { score: 0, signals: [], agreement: 0, penalties: [] } }) });
    expect(got).toMatchObject({ ok: true, answer: { outcome: "failed", priceCents: null, currency: null, reason: "no_price", retryable: false, observation: "extraction_failed" } });
    const retry = read({ ...good(), outcome: "retry", failure: undefined, result: res({ reason: "timeout" }) });
    expect(retry).toMatchObject({ ok: true, answer: { outcome: "retry", priceCents: null, retryable: true } });
  });
  it("clamps a confidence it cannot believe and defaults an unknown observation", () => {
    const got = read({ ...good(), failure: undefined, result: res({ status: "confirmed", amountCents: 24900, currency: "AUD", confidence: { score: 900, signals: [], agreement: 1, penalties: [] } }) });
    expect(got).toMatchObject({ ok: true, answer: { confidence: 100 } });
    const unknownResult = res({ reason: "no_price" });
    (unknownResult as { status: string }).status = "made_up";
    const unknown = read({ ...good(), outcome: "failed", failure: undefined, result: unknownResult });
    expect(unknown).toMatchObject({ ok: true, answer: { observation: "extraction_failed" } });
  });
});

describe("the same page", () => {
  it("is https, the same store and path, with every one of our choices in theirs", () => {
    expect(samePage("https://shop.example/p/1?variant=2", "https://shop.example/p/1?variant=2&utm_source=email")).toBe(true);
    expect(samePage("https://www.shop.example/p/1", "https://shop.example/p/1")).toBe(true);
    expect(samePage("https://shop.example/p/1/", "https://shop.example/p/1")).toBe(true);
    expect(samePage("https://shop.example/p/1?variant=2", "https://shop.example/p/1")).toBe(false);
    expect(samePage("https://shop.example/p/1", "https://shop.example/p/2")).toBe(false);
    expect(samePage("https://shop.example/p/1", "https://other.example/p/1")).toBe(false);
    expect(samePage("https://shop.example/p/1", "http://shop.example/p/1")).toBe(false);
    expect(samePage("https://shop.example/p/1", "not a url")).toBe(false);
  });
});

describe("waiting after a failed look", () => {
  it("waits longer each time and stops at the last attempt", () => {
    expect([1, 2, 3, 4, 5].map((n) => afterFailure(n, 10, 0.5))).toEqual([{ step: "retry", waitSeconds: 30 }, { step: "retry", waitSeconds: 120 }, { step: "retry", waitSeconds: 480 }, { step: "retry", waitSeconds: 1920 }, { step: "retry", waitSeconds: 3600 }]);
    expect(afterFailure(3, 3, 0.5)).toEqual({ step: "give_up" });
    expect(afterFailure(4, 3, 0.5)).toEqual({ step: "give_up" });
  });
  it("spreads the wait, and never beyond an hour", () => {
    const wait = (n: number, max: number, j: number) => { const s = afterFailure(n, max, j); return s.step === "retry" ? s.waitSeconds : -1; };
    expect(wait(1, 5, 0)).toBe(24);
    expect(wait(1, 5, 1)).toBe(36);
    expect(wait(3, 8, 1)).toBe(576);
    // The hour cap is applied to the base wait; the spread is applied after, exactly as backoffSeconds does it.
    expect(wait(9, 12, 0.5)).toBe(3600);
    expect(wait(9, 12, 1)).toBe(4320);
    expect(wait(12, 12, 0.5)).toBe(-1);
  });
});

describe("the message sent to Price Track", () => {
  const o = { eventId: eventIdFor(TASK.requestId), productId: "listing-1", executionId: TASK.taskId };
  it("names itself the same way on every attempt", () => {
    expect(eventIdFor(TASK.requestId)).toBe(`analyst_${TASK.requestId}`);
    expect(eventIdFor(TASK.requestId)).toBe(o.eventId);
    const event = priceEvent(answer(), o);
    expect(event).toMatchObject({ eventId: o.eventId, eventType: PRICE_EVENT_TYPE, executionId: TASK.taskId, productId: "listing-1", status: "success", price: 249, currency: "AUD", enteredBy: ENTERED_BY });
    expect(PRICE_EVENT_TYPE).toBe("price.monitor.result");
    expect(ENTERED_BY).toBe("analyst");
  });
  it("carries the price as dollars, the method, the stock and the time it was read", () => {
    const event = priceEvent(answer({ priceCents: 24999, confidence: 92, method: "browser", stock: "out_of_stock" }), o);
    expect(event).toMatchObject({ price: 249.99, confidence: 0.92, extractionMethod: "browser", availability: "out_of_stock", priceType: "current", observedAt: new Date(NOW * 1000).toISOString(), sourceUrl: TASK.url });
    expect(event.rrp).toBeUndefined();
    expect(priceEvent(answer({ stock: "unknown" }), o).availability).toBeUndefined();
    expect(priceEvent(answer({ method: null }), o).extractionMethod).toBeUndefined();
  });
  it("shows a sale as a sale, with the price it was", () => {
    const event = priceEvent(answer({ priceCents: 19900, originalCents: 24900 }), o);
    expect(event).toMatchObject({ price: 199, priceType: "promotional", rrp: 249 });
    expect(priceEvent(answer({ priceCents: 24900, originalCents: 24900 }), o).priceType).toBe("current");
  });
  it("sends no price at all when the look failed", () => {
    const failed = priceEvent(answer({ outcome: "failed", priceCents: null, currency: null, reason: "no_price" }), o);
    expect(failed).toMatchObject({ status: "failed", errorCode: "NO_PRICE" });
    expect(failed.price).toBeUndefined();
    expect(failed.currency).toBeUndefined();
    expect(failed.confidence).toBeUndefined();
    expect(failed.enteredBy).toBe("analyst");
    expect(priceEvent(answer({ outcome: "unsupported", priceCents: null, currency: null, reason: "challenge" }), o).errorCode).toBe("CHALLENGE");
    const odd = priceEvent(answer({ outcome: "failed", priceCents: null, currency: null, reason: "no_price", category: null }), o);
    expect(odd.errorCode).toMatch(/^[A-Z0-9_]{1,60}$/);
    expect(priceEvent(answer({ outcome: "failed", priceCents: null, currency: null, reason: null }), o).errorCode).toBe("EXTRACTION_FAILED");
  });
});

describe("Price Track's answer", () => {
  it("counts only an acknowledgement as delivered", () => {
    expect(deliveryVerdict(200, '{"result":"accepted"}', 1, 3, 0.5)).toEqual({ ack: "accepted", settle: "completed" });
    expect(deliveryVerdict(200, '{"result":"accepted","duplicate":true}', 1, 3, 0.5)).toEqual({ ack: "accepted:duplicate", settle: "completed" });
    expect(deliveryVerdict(200, '{"result":"checked","reason":"test"}', 1, 3, 0.5)).toMatchObject({ ack: "checked:test", settle: "completed" });
    expect(deliveryVerdict(200, '{"result":"noted","reason":"bad_time"}', 1, 3, 0.5)).toMatchObject({ ack: "noted:bad_time", settle: "completed" });
    expect(deliveryVerdict(200, '{"result":"something_new"}', 1, 3, 0.5).settle).toBe("failed");
    expect(deliveryVerdict(200, "not json", 1, 3, 0.5).settle).toBe("failed");
  });
  it("never sends again something Price Track understood and refused", () => {
    expect(deliveryVerdict(422, '{"error":"wrong_page"}', 1, 3, 0.5)).toMatchObject({ ack: "refused:wrong_page", settle: "failed", error: "wrong_page" });
    expect(deliveryVerdict(400, '{"error":"bad_event_id"}', 1, 3, 0.5)).toMatchObject({ settle: "failed", error: "bad_event_id" });
    expect(deliveryVerdict(401, '{"error":"signature_mismatch"}', 1, 3, 0.5)).toMatchObject({ settle: "failed", error: "signature_mismatch" });
    expect(deliveryVerdict(413, "", 1, 3, 0.5)).toMatchObject({ settle: "failed", error: "too_large" });
  });
  it("sends again after a server error, a throttle or a lost connection, then gives up", () => {
    expect(deliveryVerdict(500, "", 1, 3, 0.5)).toMatchObject({ ack: "unanswered:500", settle: "retry", wait: 30 });
    expect(deliveryVerdict(429, "", 2, 3, 0.5)).toMatchObject({ settle: "retry", wait: 120 });
    expect(deliveryVerdict(500, "", 3, 3, 0.5)).toMatchObject({ ack: "unanswered:500", settle: "failed" });
    expect(deliveryFailed(1, 2, "fetch failed", 0.5)).toMatchObject({ ack: "unanswered:network", settle: "retry", wait: 30, error: "fetch failed" });
    expect(deliveryFailed(2, 2, "fetch failed", 0.5)).toMatchObject({ settle: "failed", error: "fetch failed" });
  });
});
