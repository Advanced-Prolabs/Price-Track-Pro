/**
 * The contract between the tracker (which owns the queue and the result destination) and the isolated browser reader
 * (which only performs the visit). It is plain data plus HMAC-SHA256, so both sides can be tested without a database.
 *
 * Nothing in a task can name a callback address: the reader answers the caller and forgets the task. Nothing in an
 * answer is believed until the tracker has checked it against the task it sent.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { categorise, RECOVERY, type FailureCategory } from "./failure";
import { isRetryable } from "./schedule";
import { normaliseCurrency } from "./money";
import type { Currency, ExtractionMethod, ExtractionResult, FailureReason, ObservationStatus, StockStatus } from "./types";
import type { VisitMethod } from "./sources";
import type { PublicData } from "./platform";

export const TASK_PATH = "/v1/task";
export const TASK_HEADER = "x-extractor-signature";
export const TASK_TOLERANCE_SECONDS = 300;
/** `eventType` of every message the analyst delivers to Price Track. */
export const PRICE_EVENT_TYPE = "price.monitor.result";
/** Recorded on each delivered price so a reader can tell an automatic look from a typed one. */
export const ENTERED_BY = "analyst";
/** How long an answer is kept so a repeated send of the same task id is answered without a second visit. */
export const TASK_ANSWER_KEEP_MS = 600_000;
export const TASK_MAX_BYTES = 64_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VISITS = ["public_data", "page", "browser"] as const;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

export function signTask(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}
/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. The same shape as the price receiver's header. */
export function taskSignatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${signTask(secret, timestamp, body)}`;
}
export type SignatureProblem = "signature_missing" | "signature_mismatch" | "clock_or_replay";
/** A message from long ago, or from the future, is never accepted: it is either late or it is being replayed. */
export function verifyTaskSignature(secret: string, header: string | undefined, body: string, nowSeconds: number, tolerance = TASK_TOLERANCE_SECONDS):
  { ok: true } | { ok: false; reason: SignatureProblem } {
  const t = /(?:^|,)\s*t=(\d{1,12})(?:,|$)/.exec(header ?? "");
  const v1 = /(?:^|,)\s*v1=([0-9a-fA-F]{64})\s*(?:,|$)/.exec(header ?? "");
  if (!t || !v1) return { ok: false, reason: "signature_missing" };
  const timestamp = Number(t[1]);
  if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: "clock_or_replay" };
  const expected = Buffer.from(signTask(secret, timestamp, body), "hex");
  const given = Buffer.from(v1[1]!, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected) ? { ok: true } : { ok: false, reason: "signature_mismatch" };
}

/** The store knowledge the tracker holds. The reader has no database, so the tracker sends it with the task. */
export interface SavedKnowledge { config: unknown; revision: number; approved: boolean }
export interface AnalystTask {
  taskId: string; requestId: string; url: string; variantKey: string | null; saved: SavedKnowledge | null;
  order: VisitMethod[] | null; publicData: PublicData | null; currentCents: number | null; patient: boolean;
  /** The store's own setting, as the tracker knows it. The reader obeys it and never opens a browser when it is false. */
  allowBrowser: boolean;
}
const savedOf = (v: unknown): SavedKnowledge | null => {
  const s = v as SavedKnowledge | null;
  return s && typeof s === "object" && typeof s.config === "object" && s.config !== null
    ? { config: s.config, revision: Number.isInteger(s.revision) ? s.revision : 0, approved: s.approved === true } : null;
};
const publicDataOf = (v: unknown): PublicData | null => {
  const p = v as PublicData | null;
  return p && typeof p === "object" && (p.platform === "shopify" || p.platform === "woocommerce") ? { platform: p.platform, currency: normaliseCurrency(p.currency) } : null;
};
const centsOf = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null);

/** Only the fields a reading needs are kept. Anything else in the body is ignored, never obeyed. */
export function parseTask(v: unknown): AnalystTask | null {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const taskId = isUuid(b.taskId) ? (b.taskId as string) : null;
  const requestId = isUuid(b.requestId) ? (b.requestId as string) : null;
  const url = typeof b.url === "string" && b.url.length <= 2000 ? b.url : null;
  const variantKey = typeof b.variantKey === "string" && b.variantKey.length <= 200 ? b.variantKey : null;
  if (!taskId || !requestId || !url) return null;
  const order = Array.isArray(b.order) ? VISITS.filter((m) => (b.order as unknown[]).includes(m)) : null;
  return { taskId, requestId, url, variantKey, saved: savedOf(b.saved), order, publicData: publicDataOf(b.publicData), currentCents: centsOf(b.currentCents), patient: b.patient === true, allowBrowser: b.allowBrowser !== false };
}

export type TaskOutcome = "confirmed" | "failed" | "unsupported" | "retry";
export interface TaskResult {
  taskId: string; requestId: string; outcome: TaskOutcome;
  /** When the page was read, as the reader saw it. */
  observedAt: string; sourceUrl: string; httpStatus: number | null; retryAfterSeconds: number | null;
  result: ExtractionResult;
  failure: { reason: FailureReason | null; category: FailureCategory | null; retryable: boolean } | null;
  browserMs: number; channel: string | null;
}
export interface ReadingResponse {
  result: ExtractionResult; httpStatus: number | null; retryAfterSeconds: number | null;
  insight?: { browserMs?: number; channel?: string | null } | null;
}

/**
 * What the reading means. A refusal by the store, or a human check, is never tried again under another name: it is
 * "unsupported" for this source. A temporary problem is "retry". Anything else is a failed look.
 */
export function taskOutcome(task: AnalystTask, r: ReadingResponse, at: Date): TaskResult {
  const result = r.result, base = {
    taskId: task.taskId, requestId: task.requestId, observedAt: at.toISOString(), sourceUrl: result.finalUrl || task.url,
    httpStatus: r.httpStatus, retryAfterSeconds: r.retryAfterSeconds, result,
    browserMs: r.insight?.browserMs ?? 0, channel: r.insight?.channel ?? null,
  };
  if (result.status === "confirmed" && result.amountCents !== null && result.currency !== null) return { ...base, outcome: "confirmed", failure: null };
  const category = categorise(result, result.status);
  const stop = result.status === "blocked" || (category !== null && RECOVERY[category].stop);
  const outcome: TaskOutcome = stop ? "unsupported" : isRetryable(result.reason) ? "retry" : "failed";
  return { ...base, outcome, failure: { reason: result.reason, category, retryable: outcome === "retry" } };
}

/* --------------------------------------------------------------------------------------------------------------------
 * What the tracker accepts back from the reader. Everything is checked against the task that was sent.
 * -------------------------------------------------------------------------------------------------------------------- */

/** The same page: https, the same store and path, and every choice in our own address is in theirs. Mirrors private.same_page. */
export function samePage(ours: string, theirs: string): boolean {
  if (typeof theirs !== "string" || !/^https:\/\//i.test(theirs)) return false;
  const host = (u: string) => (u.match(/^https:\/\/([^/?#]+)/i)?.[1] ?? "").toLowerCase().replace(/^www\./, "");
  const path = (u: string) => (u.match(/^https:\/\/[^/?#]+([^?#]*)/i)?.[1] ?? "").replace(/\/+$/, "");
  const params = (u: string) => new Set((u.match(/\?([^#]*)/)?.[1] ?? "").split("&").filter(Boolean));
  if (!host(theirs) || host(ours) !== host(theirs)) return false;
  if (path(ours) !== path(theirs)) return false;
  for (const p of params(ours)) if (!params(theirs).has(p)) return false;
  return true;
}

export type AnswerProblem =
  | "not_object" | "task_mismatch" | "bad_outcome" | "bad_time" | "bad_result"
  | "wrong_page" | "bad_price" | "not_aud" | "low_confidence";

/** The validated answer the tracker acts on. Only fields the tracker needs, all of them checked. */
export interface AnalystAnswer {
  taskId: string; requestId: string; outcome: TaskOutcome;
  observedAt: string; observedAtMs: number; sourceUrl: string;
  httpStatus: number | null; retryAfterSeconds: number | null;
  priceCents: number | null; currency: Currency | null; confidence: number; method: ExtractionMethod | null;
  stock: StockStatus | null; originalCents: number | null; reason: FailureReason | null; category: FailureCategory | null;
  retryable: boolean; browserMs: number; channel: string | null;
  /** What the reader saw, in the tracker's own words: confirmed, extraction_failed, blocked, product_unavailable… */
  observation: ObservationStatus;
}
const OUTCOMES: TaskOutcome[] = ["confirmed", "failed", "unsupported", "retry"];
const OBSERVATIONS: ObservationStatus[] = ["confirmed", "probable", "unverified", "extraction_failed", "blocked", "product_unavailable", "price_changed_unexpectedly"];
const STOCKS: StockStatus[] = ["in_stock", "out_of_stock", "preorder", "backorder", "limited", "unknown"];
const METHODS: ExtractionMethod[] = ["api", "static", "browser", "human"];
const MAX_PRICE_CENTS = 100_000_000;
const CONFIDENCE_FLOOR = 60;

/** Reads the JSON the reader answered. A price counts only when it is this page's, in Australian dollars, and sure. */
export function readTaskAnswer(task: AnalystTask, value: unknown, nowSeconds: number): { ok: true; answer: AnalystAnswer } | { ok: false; reason: AnswerProblem } {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, reason: "not_object" };
  if (v.taskId !== task.taskId || v.requestId !== task.requestId) return { ok: false, reason: "task_mismatch" };
  if (!OUTCOMES.includes(v.outcome as TaskOutcome)) return { ok: false, reason: "bad_outcome" };
  const outcome = v.outcome as TaskOutcome;
  const observedAtMs = typeof v.observedAt === "string" ? Date.parse(v.observedAt) : NaN;
  if (!Number.isFinite(observedAtMs) || observedAtMs > nowSeconds * 1000 + 300_000 || observedAtMs < nowSeconds * 1000 - 6 * 3_600_000) return { ok: false, reason: "bad_time" };
  const result = v.result as Record<string, unknown> | null;
  if (!result || typeof result !== "object" || Array.isArray(result)) return { ok: false, reason: "bad_result" };
  const sourceUrl = typeof v.sourceUrl === "string" && v.sourceUrl.length <= 2000 ? v.sourceUrl : null;
  if (!sourceUrl) return { ok: false, reason: "wrong_page" };
  const reason = typeof result.reason === "string" ? (result.reason as FailureReason) : null;
  const failure = v.failure as { category?: unknown } | null;
  const category = failure && typeof failure.category === "string" ? (failure.category as FailureCategory) : null;
  const confidenceRaw = (result.confidence as { score?: unknown } | null)?.score;
  const confidence = typeof confidenceRaw === "number" && Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(100, confidenceRaw)) : 0;
  const method = METHODS.includes(result.method as ExtractionMethod) ? (result.method as ExtractionMethod) : null;
  const stock = STOCKS.includes(result.stock as StockStatus) ? (result.stock as StockStatus) : null;
  const observation = OBSERVATIONS.includes(result.status as ObservationStatus) ? (result.status as ObservationStatus) : "extraction_failed";
  const originalCents = Number.isSafeInteger(result.originalCents) && (result.originalCents as number) > 0 ? (result.originalCents as number) : null;
  const base = {
    taskId: task.taskId, requestId: task.requestId, outcome, observedAt: new Date(observedAtMs).toISOString(), observedAtMs, sourceUrl,
    httpStatus: typeof v.httpStatus === "number" ? v.httpStatus : null, retryAfterSeconds: typeof v.retryAfterSeconds === "number" ? v.retryAfterSeconds : null,
    confidence, method, stock, originalCents, reason, category, retryable: outcome === "retry",
    browserMs: typeof v.browserMs === "number" && Number.isFinite(v.browserMs) ? v.browserMs : 0, channel: typeof v.channel === "string" ? v.channel : null, observation,
  };
  if (outcome !== "confirmed") return { ok: true, answer: { ...base, priceCents: null, currency: null } };
  // A confirmed price has to be believable: cents, in AUD, from the product's own page, with the confidence the receiver asks for.
  if (!samePage(task.url, sourceUrl)) return { ok: false, reason: "wrong_page" };
  const cents = result.amountCents;
  if (!Number.isSafeInteger(cents) || (cents as number) < 1 || (cents as number) > MAX_PRICE_CENTS) return { ok: false, reason: "bad_price" };
  const currency = normaliseCurrency(result.currency);
  if (currency !== "AUD") return { ok: false, reason: "not_aud" };
  if (confidence < CONFIDENCE_FLOOR) return { ok: false, reason: "low_confidence" };
  return { ok: true, answer: { ...base, priceCents: cents as number, currency } };
}

/** What the tracker does next after a failed look. Bounded: after the last attempt the request ends as failed. */
export type NextStep = { step: "retry"; waitSeconds: number } | { step: "give_up" };
export function afterFailure(attempts: number, maxAttempts: number, jitter = Math.random()): NextStep {
  if (attempts >= maxAttempts) return { step: "give_up" };
  const wait = Math.round(Math.min(3600, 30 * 4 ** Math.max(0, attempts - 1)) * (0.8 + jitter * 0.4));
  return { step: "retry", waitSeconds: wait };
}

export interface PriceEventOptions { eventId: string; productId: string; executionId: string }
/** The message delivered to Price Track. Same shape the P6 receiver has always accepted; nothing secret is in it. */
export interface PriceEvent {
  eventId: string; eventType: string; executionId: string; productId: string; status: "success" | "failed";
  price?: number; currency?: string; confidence?: number; extractionMethod?: string; enteredBy: string;
  availability?: string; priceType?: "current" | "promotional"; rrp?: number; observedAt: string; sourceUrl: string;
  errorCode?: string; error?: string;
}
const dollars = (cents: number) => Number((cents / 100).toFixed(2));
const codeOf = (reason: string | null) => (reason ?? "extraction_failed").toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 60);

/** One message per look: the price when it was read, or an error code and no price — never a zero, never a guess. */
export function priceEvent(answer: AnalystAnswer, o: PriceEventOptions): PriceEvent {
  const base = { eventId: o.eventId, eventType: PRICE_EVENT_TYPE, executionId: o.executionId, productId: o.productId, observedAt: answer.observedAt, sourceUrl: answer.sourceUrl, enteredBy: ENTERED_BY };
  if (answer.outcome === "confirmed" && answer.priceCents !== null && answer.currency !== null) {
    const event: PriceEvent = {
      ...base, status: "success", price: dollars(answer.priceCents), currency: answer.currency,
      confidence: Math.round((answer.confidence / 100) * 100) / 100,
      ...(answer.method ? { extractionMethod: answer.method } : {}),
      ...(answer.stock && answer.stock !== "unknown" ? { availability: answer.stock } : {}),
      priceType: answer.originalCents !== null && answer.originalCents > answer.priceCents ? "promotional" : "current",
    };
    if (answer.originalCents !== null && answer.originalCents > answer.priceCents && answer.originalCents <= MAX_PRICE_CENTS) event.rrp = dollars(answer.originalCents);
    return event;
  }
  return { ...base, status: "failed", errorCode: codeOf(answer.reason), error: `The analyst could not read a price (${answer.reason ?? answer.outcome})` };
}

/** The stable id of the one message a request produces. The same on every retry, so the receiver counts it once. */
export const eventIdFor = (requestId: string) => `analyst_${requestId}`;

/* --------------------------------------------------------------------------------------------------------------------
 * Price Track's answer to a message. Only a 2xx acknowledgement counts as delivered.
 * -------------------------------------------------------------------------------------------------------------------- */

export interface DeliveryVerdict { ack: string; settle: "completed" | "retry" | "failed"; error?: string; wait?: number }

/** What Price Track's answer means. A 5xx, a 429 or a lost connection is sent again with the same event id. */
export function deliveryVerdict(status: number, body: string, attempt: number, maxAttempts: number, jitter: number = Math.random()): DeliveryVerdict {
  let data: { result?: string; reason?: string; error?: string; duplicate?: boolean } = {};
  try { data = JSON.parse(body) as typeof data; } catch { /* not an answer from the price address */ }
  if (status === 200) {
    if (data.result === "accepted") return { ack: data.duplicate === true ? "accepted:duplicate" : "accepted", settle: "completed" };
    if (data.result === "checked") return { ack: `checked${data.reason ? `:${data.reason}` : ""}`, settle: "completed" };
    if (data.result === "noted") return { ack: `noted${data.reason ? `:${data.reason}` : ""}`, settle: "completed" };
    return { ack: `unexpected:${(data.result ?? "none").slice(0, 40)}`, settle: "failed", error: "unexpected answer" };
  }
  // Understood and rejected: sending the same message again cannot help.
  if (status === 422) {
    const why = data.reason ?? data.error ?? "refused";
    return { ack: `refused:${why}`, settle: "failed", error: why };
  }
  if (status === 400 || status === 401 || status === 413) {
    const why = data.error ?? (status === 413 ? "too_large" : "bad_request");
    return { ack: `refused:${why}`, settle: "failed", error: why };
  }
  const step = afterFailure(attempt, maxAttempts, jitter);
  if (step.step === "give_up") return { ack: `unanswered:${status}`, settle: "failed", error: `HTTP ${status}` };
  return { ack: `unanswered:${status}`, settle: "retry", error: `HTTP ${status}`, wait: step.waitSeconds };
}

/** The answer when the message never reached Price Track at all. */
export function deliveryFailed(attempt: number, maxAttempts: number, why: string, jitter: number = Math.random()): DeliveryVerdict {
  const step = afterFailure(attempt, maxAttempts, jitter);
  return step.step === "give_up"
    ? { ack: "unanswered:network", settle: "failed", error: why }
    : { ack: "unanswered:network", settle: "retry", error: why, wait: step.waitSeconds };
}
