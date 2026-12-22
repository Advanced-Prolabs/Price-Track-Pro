import type pg from "pg";
import { getDomain } from "tldts";
import { adapterFor, backoffSeconds, canonicalUrl, emptyResult, isRetryable, type ExtractionResult } from "@ptp/engine";
import { recordReading } from "./record";

export interface Extraction { result: ExtractionResult; httpStatus: number | null; retryAfterSeconds: number | null }
export type Extractor = (req: { url: string; variantKey: string | null; allowBrowser: boolean }) => Promise<Extraction>;
export interface Job { id: string; kind: "preview" | "monitor" | "recheck"; listing_id: string | null; preview_id: string | null; retailer_id: string | null; attempts: number; max_attempts: number }

export async function inTx<T>(db: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try { await tx.query("begin"); const r = await fn(tx); await tx.query("commit"); return r; } catch (e) { await tx.query("rollback").catch(() => {}); throw e; } finally { tx.release(); }
}

interface Policy { may_check: boolean; allow_browser: boolean; blocked_until: Date | null; enabled: boolean; retailer_id: string; name: string }
const policyFor = async (db: pg.Pool | pg.PoolClient, where: string, v: string): Promise<Policy | undefined> =>
  (await db.query(`select ap.*, private.may_check(ap.access) as may_check, r.name, coalesce(ra.enabled, true) as enabled from retailers r join retailer_access_policies ap on ap.retailer_id = r.id left join retailer_adapters ra on ra.retailer_id = r.id where ${where}`, [v])).rows[0];
const byDomain = (db: pg.Pool | pg.PoolClient, domain: string) => policyFor(db, "r.id = (select retailer_id from retailer_domains where domain = $1)", domain);

/** Runs one claimed job to a final state. Safe to call twice for the same job. */
export async function runJob(db: pg.Pool, job: Job, extract: Extractor, now = () => new Date()): Promise<void> {
  try {
    if (job.kind === "preview") await runPreview(db, job, extract, now); else await runCheck(db, job, extract, now);
  } catch (e) {
    // Nothing was recorded: the transaction rolled back. Try again later, or give up visibly.
    await retryOrBury(db, job, `internal: ${(e as Error).message}`.slice(0, 500), true);
  }
}

async function retryOrBury(db: pg.Pool, job: Job, error: string, final: boolean): Promise<boolean> {
  if (job.attempts < job.max_attempts) {
    await db.query(`update monitoring_jobs set status = 'queued', run_at = now() + make_interval(secs => $2), locked_by = null, locked_until = null, last_error = $3 where id = $1 and status = 'running'`, [job.id, job.kind === "preview" ? 3 : backoffSeconds(job.attempts), error]);
    return true;
  }
  if (final) {
    await db.query(`update monitoring_jobs set status = 'dead', finished_at = now(), last_error = $2, locked_until = null where id = $1`, [job.id, error]);
    if (job.preview_id) await db.query(`update url_previews set status = 'failed', result = '{"reason":"internal"}', finished_at = now() where id = $1 and status = 'pending'`, [job.preview_id]);
    if (job.listing_id) await db.query(`update product_listings set consecutive_failures = consecutive_failures + 1, next_check_at = now() + interval '1 day' where id = $1`, [job.listing_id]);
  }
  return false;
}

async function runCheck(db: pg.Pool, job: Job, extract: Extractor, now: () => Date) {
  const l = (await db.query(`select url, variant_key, retailer_id from product_listings where id = $1`, [job.listing_id])).rows[0];
  const policy = await policyFor(db, "r.id = $1", l.retailer_id);
  if (!policy || !policy.may_check || !policy.enabled) {
    await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'retailer switched off' where id = $1`, [job.id]); return;
  }
  const x = await extract({ url: l.url, variantKey: l.variant_key || null, allowBrowser: policy.allow_browser });
  if (isRetryable(x.result.reason) && x.result.amountCents === null && (await retryOrBury(db, job, x.result.reason!, false))) return;
  await inTx(db, async (tx) => {
    const rec = await recordReading(tx, { listingId: job.listing_id!, jobId: job.id, result: x.result, now: now(), retryAfterSeconds: x.retryAfterSeconds });
    await finish(tx, job, x, policy.retailer_id, rec.assessment.status);
  });
}

async function finish(tx: pg.PoolClient, job: Job, x: Extraction, retailerId: string, status: string) {
  const r = x.result, bad = ["extraction_failed", "blocked"].includes(status), method = r.method ?? "static";
  await tx.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, result_status = $3, duration_ms = $4, last_error = $5, listing_id = coalesce(listing_id, $6), retailer_id = $7 where id = $1`,
    [job.id, status === "extraction_failed" && isRetryable(r.reason) ? "dead" : bad ? "failed" : "succeeded", status, r.durationMs, r.reason, job.listing_id, retailerId]);
  await tx.query(`insert into extraction_metrics as m values ($1, ($6::timestamptz at time zone 'Australia/Sydney')::date, $2, $3, 1, $4, $5) on conflict (retailer_id, day, method, status) do update set runs = m.runs + 1, total_ms = m.total_ms + excluded.total_ms, total_confidence = m.total_confidence + excluded.total_confidence`, [retailerId, method, status, r.durationMs, r.confidence.score, new Date()]);
  if (bad || status === "price_changed_unexpectedly" || status === "unverified")
    await tx.query(`insert into extraction_diagnostics (job_id, listing_id, url, final_url, http_status, reason, detail) values ($1,$2,$3,$4,$5,$6,$7)`, [job.id, job.listing_id, r.url, r.finalUrl, x.httpStatus, r.reason, JSON.stringify({ candidates: r.candidates, confidence: r.confidence, notes: r.notes, product: r.product })]);
  await tx.query(bad ? `update retailer_adapters set last_failure_at = now(), last_failure_reason = $2 where retailer_id = $1` : `update retailer_adapters set last_success_at = now(), version = $2 where retailer_id = $1`, [retailerId, bad ? r.reason : r.adapterVersion]);
  // A refusal applies to the whole site, so every product there waits.
  if (status === "blocked" && ["rate_limited", "challenge", "access_denied"].includes(r.reason ?? "")) {
    const secs = r.reason === "rate_limited" ? Math.max(x.retryAfterSeconds ?? 3600, 600) : 86_400;
    await tx.query(`update retailer_access_policies set blocked_until = greatest(blocked_until, now() + make_interval(secs => $2)) where retailer_id = $1`, [retailerId, secs]);
    await tx.query(`insert into security_events (kind, severity, detail) values ('retailer_refused_access', 'warning', $1)`, [JSON.stringify({ retailer_id: retailerId, reason: r.reason })]);
  }
}

async function runPreview(db: pg.Pool, job: Job, extract: Extractor, now: () => Date) {
  const v = (await db.query(`select * from url_previews where id = $1`, [job.preview_id])).rows[0];
  if (!v || v.status !== "pending") { await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now() where id = $1`, [job.id]); return; }
  const end = async (status: "ready" | "failed", result: object, listingId: string | null) => {
    await db.query(`update url_previews set status = $2, result = $3, listing_id = $4, finished_at = now() where id = $1`, [v.id, status, JSON.stringify(result), listingId]);
    await db.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, listing_id = coalesce(listing_id, $3) where id = $1 and status = 'running'`, [job.id, status === "ready" ? "succeeded" : "failed", listingId]);
  };
  let c: { url: string; variantKey: string };
  try { c = canonicalUrl(v.url, v.variant_key); } catch { return end("failed", { reason: "unsafe_url" }, null); }
  const domain = getDomain(c.url);
  if (!domain) return end("failed", { reason: "unsafe_url" }, null);
  let policy = await byDomain(db, domain);
  if (policy ? !policy.may_check || !policy.enabled : !(await db.query(`select private.may_check('unreviewed') as ok`)).rows[0].ok) return end("failed", { reason: "policy_restricted", retailer: policy?.name ?? domain }, null);
  if (policy?.blocked_until && policy.blocked_until > new Date()) return end("failed", { reason: "blocked_recently", retailer: policy.name, until: policy.blocked_until }, null);

  // Somebody may already track this page. A recent shared reading saves the retailer a visit.
  const known = (await db.query(`select * from product_listings where url = $1 and variant_key = $2`, [c.url, c.variantKey])).rows[0];
  if (known?.last_confirmed_at && known.last_status === "confirmed" && now().getTime() - known.last_confirmed_at.getTime() < 6 * 3_600_000) return end("ready", await summary(db, known.id, null), known.id);

  const x = await extract({ url: c.url, variantKey: c.variantKey || null, allowBrowser: policy?.allow_browser ?? true });
  const r = x.result;
  if (isRetryable(r.reason) && r.amountCents === null && (await retryOrBury(db, job, r.reason!, false))) return;
  if (r.amountCents === null) {
    if (policy) await inTx(db, (tx) => finish(tx, job, x, policy!.retailer_id, r.status));
    return end("failed", { reason: r.reason ?? "no_price", status: r.status, variants: r.variants.slice(0, 50), title: r.product.name, retailer: policy?.name ?? domain }, null);
  }
  const listingId = await inTx(db, async (tx) => {
    await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`retailer:${domain}`]);
    policy ??= await byDomain(tx, domain);
    if (!policy) {
      const id = (await tx.query(`insert into retailers (name, homepage) values ($1, $2) returning id`, [domain, `https://${new URL(c.url).hostname}`])).rows[0].id;
      await tx.query(`insert into retailer_domains values ($1, $2)`, [domain, id]);
      await tx.query(`insert into retailer_access_policies (retailer_id) values ($1)`, [id]);
      await tx.query(`insert into retailer_adapters (retailer_id, adapter_id, version) values ($1, $2, $3)`, [id, adapterFor(c.url).id, r.adapterVersion]);
      policy = (await byDomain(tx, domain))!;
    }
    const label = r.variants.find((o) => o.key === r.variantKey)?.label ?? null;
    const id = (await tx.query(`insert into product_listings (retailer_id, url, variant_key, variant_label, title) values ($1,$2,$3,$4,$5) on conflict (url, variant_key) do update set variant_label = excluded.variant_label returning id`, [policy.retailer_id, c.url, c.variantKey, label, r.product.name?.slice(0, 300)])).rows[0].id;
    const rec = await recordReading(tx, { listingId: id, jobId: job.id, result: r, now: now() });
    // The preview job keeps no listing until it ends, so it cannot collide with a scheduled check.
    await finish(tx, job, x, policy.retailer_id, rec.assessment.status);
    return id as string;
  });
  await end("ready", await summary(db, listingId, r), listingId);
}

async function summary(db: pg.Pool, listingId: string, r: ExtractionResult | null) {
  const l = (await db.query(`select l.*, rt.name as retailer, p.name as product_name, p.brand, p.model, p.image_url,
      (select row_to_json(o) from (select status, amount_cents, currency, original_cents, stock, confidence, observed_at from price_observations where listing_id = l.id and amount_cents is not null order by observed_at desc limit 1) o) as latest,
      (select count(*)::int from product_listings x where x.product_id = l.product_id and x.id <> l.id) as others
    from product_listings l join retailers rt on rt.id = l.retailer_id left join products p on p.id = l.product_id where l.id = $1`, [listingId])).rows[0];
  return { retailer: l.retailer, title: l.title, brand: l.brand, model: l.model, image_url: l.image_url, product: l.product_name, match_confidence: l.match_confidence, match_basis: l.match_basis, other_retailers: l.others,
    variant_label: l.variant_label, latest: l.latest, reason: r?.reason ?? null, variants: r?.variants.slice(0, 50) ?? [], shared: r === null };
}
