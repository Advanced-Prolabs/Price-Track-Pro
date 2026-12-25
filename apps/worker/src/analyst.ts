import type pg from "pg";
import {
  afterFailure, deliveryFailed, deliveryVerdict, eventIdFor, priceEvent, readTaskAnswer, taskSignatureHeader,
  TASK_HEADER, TASK_PATH,
  type AnalystAnswer, type AnalystTask, type PriceEvent, type SavedKnowledge, type VisitMethod,
} from "@ptp/engine";
import { knowledgeOf } from "./intelligence";
import { policyFor } from "./jobs";
import { choose } from "./sources";

/**
 * The analyst: the tracker looks at a page because a customer follows it, writes a price request in the database,
 * claims it, sends one signed task to the isolated reader, checks what came back, and sends the result to Price Track
 * through the ordinary supplier connection. The queue in the database is the only record of what is still to do: a
 * worker that stops mid-way loses nothing and any other worker carries on.
 *
 * Nothing here opens a shop, and nothing the reader says is used without a check.
 */

export interface PriceRequest {
  id: string; listing_id: string; retailer_id: string; product_id: string | null; supplier_id: string | null;
  owner_id: string | null; reason: string; currency: string | null;
  status: "pending" | "processing" | "retry_scheduled" | "completed" | "failed" | "unsupported" | "expired";
  attempts: number; max_attempts: number; execution_id: string | null; event_id: string | null;
  outcome: "confirmed" | "failed" | "unsupported" | null;
  delivery: PriceEvent | null; delivery_attempts: number; delivery_ack: string | null;
}
export type Logger = (level: "info" | "warn" | "error", msg: string, extra?: object) => void;
export interface AnalystOptions {
  /** The worker that holds the lease. Only it may finish a request it claimed. */
  id: string;
  /** Where the isolated reader takes signed tasks, such as http://extractor:8082 */
  taskUrl: string;
  /** The secret shared with the reader to sign a task. The reader's bearer token is never used here. */
  secret: string;
  /** The website's address. Price Track's receiver is at /api/webhooks/prices/<supplierId>. */
  appUrl: string;
  leaseSeconds?: number; limit?: number; timeoutMs?: number;
  /** Seconds since the epoch. Tests set the clock here. */
  now?: () => number;
  /** Spread on retry waits. Tests set it to zero. */
  jitter?: () => number;
  log?: Logger;
  fetch?: typeof fetch;
}
export interface AnalystRun { claimed: number; completed: number; retried: number; failed: number }
export type Step = "completed" | "retried" | "failed";
const defaultLog: Logger = (level, msg, extra = {}) => console.log(JSON.stringify({ level, msg, at: new Date().toISOString(), ...extra }));
const machine = (e: unknown) => (e as Error).message;

/** Takes up to `limit` requests that are due. A request another worker holds is skipped. */
export async function claimRequests(db: pg.Pool, worker: string, leaseSeconds = 180, limit = 4): Promise<PriceRequest[]> {
  return (await db.query(`select * from private.claim_price_requests($1, $2, $3)`, [worker, leaseSeconds, limit])).rows as PriceRequest[];
}

/** What the look needs to know before the reader is asked: the page, the customer's price and the store's own rules. */
async function taskFor(db: pg.Pool, r: PriceRequest): Promise<AnalystTask | null> {
  const l = (await db.query(
    `select l.url, l.variant_key, l.current_cents, l.identity, l.owner_id, private.may_visit(l.retailer_id) as may_visit
       from product_listings l where l.id = $1`, [r.listing_id])).rows[0] as
    { url: string; variant_key: string; current_cents: number | null; identity: Record<string, unknown> | null; owner_id: string | null; may_visit: boolean } | undefined;
  if (!l) return null;
  // A page a customer added is only ever looked at for that customer, and never for one who has moved on.
  if (l.owner_id && l.owner_id !== r.owner_id) return null;
  const policy = await policyFor(db, "r.id = $1", r.retailer_id);
  // A store that has said no is not visited again: the store's rules outrank the queue.
  if (!policy || !policy.enabled || !policy.may_check || !l.may_visit) return null;
  const { saved } = await knowledgeOf(db, r.retailer_id);
  const hasProvider = (await db.query(`select private.has_source($1, 'provider') as ok`, [r.retailer_id])).rows[0].ok as boolean;
  // The store's own supplier feed is this service's output, not another way in, so it is not offered as a source here.
  const plan = await choose(db, policy, { mayVisit: true, hasFeed: false, hasProvider, again: r.attempts > 1 });
  const visits = plan.order.filter((m): m is VisitMethod => m === "public_data" || m === "page" || m === "browser");
  return {
    taskId: r.execution_id!, requestId: r.id, url: l.url, variantKey: l.variant_key || null,
    saved: saved as SavedKnowledge | null, order: visits.length ? visits : null,
    publicData: (plan as { publicData?: AnalystTask["publicData"] }).publicData ?? null,
    currentCents: l.current_cents, patient: r.attempts > 1, allowBrowser: policy.allow_browser,
  };
}

export interface SentTask { status: number; body: string }
/** One signed task, sent to the reader. The signature covers the exact bytes of the body. */
export async function sendTask(o: AnalystOptions, task: AnalystTask): Promise<SentTask> {
  const body = JSON.stringify(task), at = (o.now ?? (() => Math.floor(Date.now() / 1000)))();
  const r = await (o.fetch ?? fetch)(`${o.taskUrl.replace(/\/$/, "")}${TASK_PATH}`, {
    method: "POST", headers: { "content-type": "application/json", [TASK_HEADER]: taskSignatureHeader(o.secret, at, body) },
    body, signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
  });
  return { status: r.status, body: await r.text() };
}

/**
 * Sends one message to Price Track and records what came back. The signature uses the supplier connection's own key,
 * over the exact bytes of the body, with the header format the receiver has always accepted. The message is written
 * down before it is sent, so a worker that stops afterwards leaves it for the next one: the page is not looked at
 * again, and the receiver sees the same event id, so a repeat is counted once.
 */
export async function deliverEvent(db: pg.Pool, o: AnalystOptions, r: PriceRequest, event: PriceEvent, step: Step): Promise<Step> {
  const log = o.log ?? defaultLog, jitter = o.jitter ?? Math.random, now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const row = (await db.query(
    `update price_requests set delivery = $2::jsonb, event_id = coalesce(event_id, $3), delivery_attempts = delivery_attempts + 1
      where id = $1 and lease_owner = $4 returning supplier_id, delivery_attempts`, [r.id, JSON.stringify(event), event.eventId, o.id])).rows[0] as
    { supplier_id: string | null; delivery_attempts: number } | undefined;
  if (!row) return "failed";
  const tryN = row.delivery_attempts, settleAs = step === "failed" ? (r.outcome === "unsupported" ? "unsupported" : "failed") : "completed";
  if (!row.supplier_id) return finish(db, o, r, "failed", "no_connection", "no supplier connection covers this store");
  const key = (await db.query(`select private.supplier_key($1) as key`, [row.supplier_id])).rows[0]?.key as string | null;
  if (!key) return finish(db, o, r, "failed", "no_connection", "the supplier connection has no key");
  const body = JSON.stringify(event);
  let status = 0, text = "", failed: string | null = null;
  try {
    const resp = await (o.fetch ?? fetch)(`${o.appUrl.replace(/\/$/, "")}/api/webhooks/prices/${row.supplier_id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-pricetrack-signature": taskSignatureHeader(key, now(), body), "x-pricetrack-event-id": event.eventId },
      body, signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
    status = resp.status; text = await resp.text();
  } catch (e) { failed = machine(e).slice(0, 200); }
  const verdict = failed ? deliveryFailed(tryN, r.max_attempts, failed, jitter()) : deliveryVerdict(status, text, tryN, r.max_attempts, jitter());
  log("info", "analyst delivery", { request: r.id, supplier: row.supplier_id, status, ack: verdict.ack, attempt: tryN });
  if (verdict.settle === "completed") return finish(db, o, r, settleAs, null, null, verdict.ack, true);
  if (verdict.settle === "failed") return finish(db, o, r, settleAs, verdict.error ?? "refused", verdict.error ?? null, verdict.ack);
  await db.query(
    `update price_requests set status = 'retry_scheduled', next_attempt_at = now() + make_interval(secs => $2), delivery_ack = $3,
        last_error = $4, error_code = 'delivery_failed', lease_owner = null, lease_expires_at = null where id = $1 and lease_owner = $5`,
    [r.id, Math.max(1, Math.round(verdict.wait ?? 30)), verdict.ack, verdict.error ?? null, o.id]);
  return "retried";
}

/** Ends a request the worker holds. Anything a finished request carries is kept for the admin's view. */
async function finish(db: pg.Pool, o: AnalystOptions, r: PriceRequest, status: "completed" | "failed" | "unsupported" | "expired",
  errorCode: string | null, lastError: string | null, ack: string | null = null, acked = false): Promise<Step> {
  await db.query(
    `update price_requests set status = $2::public.price_request_status, outcome = coalesce($3, outcome), error_code = coalesce($4, error_code),
        last_error = coalesce($5, last_error), delivery_ack = coalesce($6, delivery_ack), acked_at = case when $7 then now() else acked_at end,
        lease_owner = null, lease_expires_at = null, completed_at = case when $2 in ('completed', 'failed', 'unsupported', 'expired') then now() else completed_at end
      where id = $1 and lease_owner = $8`,
    [r.id, status, r.outcome, errorCode, lastError, ack, acked, o.id]);
  return status === "completed" ? "completed" : status === "failed" || status === "unsupported" ? "failed" : "retried";
}

/** Records the visit's own outcome on the request: used by the reader's answer before any message is sent. */
async function setOutcome(db: pg.Pool, o: AnalystOptions, r: PriceRequest, outcome: "confirmed" | "failed" | "unsupported", observation: string | null): Promise<void> {
  await db.query(`update price_requests set outcome = $2, result_status = $3::public.observation_status where id = $1 and lease_owner = $4 and outcome is null`,
    [r.id, outcome, observation, o.id]);
  r.outcome = outcome;
}

/** A request goes back in the queue to be tried later. The wait grows with each try and has a ceiling. */
async function retryVisit(db: pg.Pool, o: AnalystOptions, r: PriceRequest, why: string, waitSeconds: number): Promise<Step> {
  await db.query(
    `update price_requests set status = 'retry_scheduled', next_attempt_at = now() + make_interval(secs => $2), error_code = $3, last_error = $4,
        lease_owner = null, lease_expires_at = null where id = $1 and lease_owner = $5`,
    [r.id, Math.max(1, waitSeconds), why.slice(0, 60), why.slice(0, 300), o.id]);
  return "retried";
}

/** The reading came back. Decide what it means and send the one message it produces. */
export async function settleAnswer(db: pg.Pool, o: AnalystOptions, r: PriceRequest, answer: AnalystAnswer): Promise<Step> {
  const event = priceEvent(answer, { eventId: r.event_id ?? eventIdFor(r.id), productId: r.listing_id, executionId: r.execution_id ?? r.id });
  if (answer.outcome === "confirmed") {
    await setOutcome(db, o, r, "confirmed", answer.observation);
    return deliverEvent(db, o, r, event, "completed");
  }
  // A store that refuses, or a page that has no price, is not tried again under another name.
  await setOutcome(db, o, r, answer.outcome === "unsupported" ? "unsupported" : "failed", answer.observation);
  if (answer.outcome === "unsupported") return deliverEvent(db, o, r, event, "failed");
  const step = afterFailure(r.attempts, r.max_attempts, (o.jitter ?? Math.random)());
  if (step.step === "retry") return retryVisit(db, o, r, answer.reason ?? "no_price", step.waitSeconds);
  return deliverEvent(db, o, r, event, "failed");
}

/** Looks at one page through the reader and settles what it says. */
async function look(db: pg.Pool, o: AnalystOptions, r: PriceRequest): Promise<Step> {
  const log = o.log ?? defaultLog, jitter = o.jitter ?? Math.random;
  const task = await taskFor(db, r);
  if (!task) {
    // The store may not be visited, or the page is somebody else's. Nothing to look at; the queue moves on.
    log("warn", "analyst cannot look at a page", { request: r.id, reason: "store_not_available" });
    return finish(db, o, r, "unsupported", "store_not_available", "this page may not be looked at now");
  }
  let sent: SentTask;
  try { sent = await sendTask(o, task); } catch (e) {
    const why = machine(e).slice(0, 200), step = afterFailure(r.attempts, r.max_attempts, jitter());
    log("warn", "analyst reader unreachable", { request: r.id, error: why });
    return step.step === "retry" ? retryVisit(db, o, r, "reader_unavailable", step.waitSeconds) : finish(db, o, r, "failed", "reader_unavailable", why);
  }
  if (sent.status !== 200) {
    const step = afterFailure(r.attempts, r.max_attempts, jitter()), why = `reader HTTP ${sent.status}`;
    log("warn", "analyst task refused", { request: r.id, status: sent.status, body: sent.body.slice(0, 200) });
    return step.step === "retry" ? retryVisit(db, o, r, sent.status === 401 ? "reader_unauthorised" : "reader_unavailable", step.waitSeconds)
      : finish(db, o, r, "failed", sent.status === 401 ? "reader_unauthorised" : "reader_unavailable", why);
  }
  let parsed: unknown = null;
  try { parsed = JSON.parse(sent.body); } catch { /* handled below */ }
  const bad = parsed as { error?: string } | null;
  if (bad && typeof bad === "object" && typeof bad.error === "string") {
    const step = afterFailure(r.attempts, r.max_attempts, jitter()), why = bad.error === "timeout" ? "reader_timeout" : "reader_error";
    log("warn", "analyst task did not answer", { request: r.id, error: bad.error });
    return step.step === "retry" ? retryVisit(db, o, r, why, step.waitSeconds) : finish(db, o, r, "failed", why, bad.error);
  }
  const nowSeconds = (o.now ?? (() => Math.floor(Date.now() / 1000)))();
  const read = readTaskAnswer(task, parsed, nowSeconds);
  if (!read.ok) {
    // An answer the tracker cannot trust is not used, and not passed on as a price.
    const why = read.reason, step = afterFailure(r.attempts, r.max_attempts, jitter());
    log("warn", "analyst answer refused", { request: r.id, reason: why });
    const protocol = why === "bad_time" || why === "bad_result" || why === "not_object" || why === "task_mismatch";
    if (protocol && step.step === "retry") return retryVisit(db, o, r, `answer_${why}`, step.waitSeconds);
    return finish(db, o, r, "failed", `answer_${why}`, `the reader's answer was refused: ${why}`);
  }
  return settleAnswer(db, o, r, read.answer);
}

/** Sends a message that was written down earlier but not yet accepted, without looking at the page again. */
async function deliverPending(db: pg.Pool, o: AnalystOptions, r: PriceRequest): Promise<Step> {
  return deliverEvent(db, o, r, r.delivery!, r.outcome === "confirmed" ? "completed" : "failed");
}

/** One round of the analyst: claim what is due, deal with each request, answer Price Track. */
export async function runAnalyst(db: pg.Pool, o: AnalystOptions): Promise<AnalystRun> {
  const log = o.log ?? defaultLog, run: AnalystRun = { claimed: 0, completed: 0, retried: 0, failed: 0 };
  const requests = await claimRequests(db, o.id, o.leaseSeconds ?? 180, o.limit ?? 4);
  run.claimed = requests.length;
  for (const r of requests) {
    let step: Step = "failed";
    try { step = r.delivery ? await deliverPending(db, o, r) : await look(db, o, r); }
    catch (e) {
      // The request stays with its lease until it runs out; the next worker to notice takes it back.
      log("error", "analyst request failed", { request: r.id, error: machine(e).slice(0, 300) });
      await db.query(`update price_requests set last_error = $2, error_code = 'worker_error' where id = $1 and lease_owner = $3`, [r.id, machine(e).slice(0, 300), o.id]).catch(() => {});
    }
    if (step === "completed") run.completed++; else if (step === "retried") run.retried++; else run.failed++;
  }
  return run;
}
