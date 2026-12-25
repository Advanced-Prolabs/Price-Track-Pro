import type pg from "pg";
import { getDomain } from "tldts";
import { adapterFor, backoffSeconds, canonicalUrl, categorise, isRetryable, RECOVERY, recoveryWait, type Check, type ExtractionResult, type ObservationStatus, type PublicData, type VisitMethod } from "@ptp/engine";
import { knowledgeOf, learn, refused, runAdapterTest, runDiscovery, runHumanPrice, type Insight, type Replayer, type SavedConfig } from "./intelligence";
import { runResearch, searchFromEnv, type SearchProvider } from "./research";
import { looksElsewhere, runCatalogue, runElsewhere, runSameModel } from "./elsewhere";
import { runDiagnosis, type Diagnoser } from "./diagnose";
import { recordReading } from "./record";
import { acquire, countSources, recordFailure, runFeed, type Downloader } from "./sources";

export interface Extraction { result: ExtractionResult; httpStatus: number | null; retryAfterSeconds: number | null; insight?: Insight; /** What the store itself answered, when another source then gave the price. */ visit?: Extraction }
export interface ExtractionRequest { url: string; variantKey: string | null; allowBrowser: boolean; saved?: SavedConfig | null; order?: VisitMethod[]; compare?: boolean; currentCents?: number | null; publicData?: PublicData | null; patient?: boolean; mode?: "check" | "discover" | "test"; knownCents?: number | null }
export type Extractor = (req: ExtractionRequest) => Promise<Extraction>;
export interface Job { id: string; kind: "preview" | "monitor" | "recheck" | "discover" | "adapter_test" | "human" | "feed" | "diagnose" | "research" | "catalogue" | "same_model" | "elsewhere"; subject_id: string | null; payload: Record<string, unknown>; listing_id: string | null; preview_id: string | null; retailer_id: string | null; attempts: number; max_attempts: number }

export async function inTx<T>(db: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try { await tx.query("begin"); const r = await fn(tx); await tx.query("commit"); return r; } catch (e) { await tx.query("rollback").catch(() => {}); throw e; } finally { tx.release(); }
}

export interface Policy { may_check: boolean; allow_browser: boolean; blocked_until: Date | null; enabled: boolean; retailer_id: string; name: string }
export const policyFor = async (db: pg.Pool | pg.PoolClient, where: string, v: string): Promise<Policy | undefined> =>
  (await db.query(`select ap.*, private.may_check(ap.access) as may_check, r.name, coalesce(ra.enabled, true) as enabled from retailers r join retailer_access_policies ap on ap.retailer_id = r.id left join retailer_adapters ra on ra.retailer_id = r.id where ${where}`, [v])).rows[0];
export const byDomain = (db: pg.Pool | pg.PoolClient, domain: string) => policyFor(db, "r.id = (select retailer_id from retailer_domains where domain = $1)", domain);

/** Runs one claimed job to a final state. Safe to call twice for the same job. */
export async function runJob(db: pg.Pool, job: Job, extract: Extractor, now = () => new Date(), replay?: Replayer, download?: Downloader, diagnose?: Diagnoser, search: SearchProvider | null = searchFromEnv(process.env)): Promise<void> {
  try {
    switch (job.kind) {
      case "preview": await runPreview(db, job, extract, now, download); break;
      case "feed": await runFeed(db, job, download); break;
      case "research": await runResearch(db, job, search, now); break;
      case "elsewhere": await runElsewhere(db, job); break;
      case "catalogue": await runCatalogue(db, job, download); break;
      case "same_model": await runSameModel(db, job, extract, now, download); break;
      case "diagnose": await runDiagnosis(db, job, diagnose); break;
      case "discover": await runDiscovery(db, job, extract, replay); break;
      case "adapter_test": await runAdapterTest(db, job, extract, replay); break;
      case "human": await runHumanPrice(db, job, now); break;
      default: await runCheck(db, job, extract, now, download);
    }
  } catch (e) {
    // Nothing was recorded: the transaction rolled back. Try again later, or give up visibly.
    await retryOrBury(db, job, `internal: ${(e as Error).message}`.slice(0, 500), true);
  }
}

export async function retryOrBury(db: pg.Pool, job: Job, error: string, final: boolean): Promise<boolean> {
  if (job.attempts < job.max_attempts) {
    await db.query(`update monitoring_jobs set status = 'queued', run_at = now() + make_interval(secs => $2), locked_by = null, locked_until = null, last_error = $3 where id = $1 and status = 'running'`, [job.id, job.kind === "preview" ? 3 : backoffSeconds(job.attempts), error]);
    return true;
  }
  if (final) {
    await db.query(`update monitoring_jobs set status = 'dead', finished_at = now(), last_error = $2, locked_until = null where id = $1`, [job.id, error]);
    if (job.preview_id) await db.query(`update url_previews set status = 'failed', result = '{"reason":"internal"}', finished_at = now() where id = $1 and status = 'pending'`, [job.preview_id]);
    if (job.listing_id && !["human", "research"].includes(job.kind)) await db.query(`update product_listings set consecutive_failures = consecutive_failures + 1, next_check_at = now() + interval '1 day' where id = $1`, [job.listing_id]);
  }
  return false;
}

async function runCheck(db: pg.Pool, job: Job, extract: Extractor, now: () => Date, download?: Downloader) {
  const l = (await db.query(`select url, variant_key, retailer_id, current_cents, identity, private.may_visit(retailer_id) as may_visit, private.has_source(retailer_id) as other from product_listings where id = $1`, [job.listing_id])).rows[0];
  const policy = await policyFor(db, "r.id = $1", l.retailer_id), again = job.payload?.again === true;
  const x = !policy?.enabled || !(l.may_visit || l.other) ? null : await acquire(db, policy, { id: job.listing_id, url: l.url, variantKey: l.variant_key, currentCents: l.current_cents, identity: l.identity }, extract, { mayVisit: l.may_visit, again, download, saved: (await knowledgeOf(db, l.retailer_id)).saved });
  if (!policy || !x) { await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = $2 where id = $1`, [job.id, policy?.enabled && l.other ? "no other source has this product" : "retailer switched off"]); await db.query(`update product_listings set next_check_at = now() + interval '1 hour' where id = $1`, [job.listing_id]); return; }
  // The kind of failure decides whether another try makes sense now, and what it does differently.
  const kind = x.result.amountCents === null ? categorise(x.result, x.result.status) : null, r = kind && RECOVERY[kind];
  if (kind && r && job.attempts <= r.tries && job.attempts < job.max_attempts) {
    await countSources(db, policy.retailer_id, x); await recordFailure(db, { retailerId: policy.retailer_id, listingId: job.listing_id, category: kind, reason: x.result.reason, method: x.insight?.channel ?? null });
    await db.query(`update monitoring_jobs set status = 'queued', run_at = now() + make_interval(secs => $2), locked_by = null, locked_until = null, last_error = $3, payload = payload || $4 where id = $1 and status = 'running'`, [job.id, recoveryWait(job.attempts), x.result.reason, JSON.stringify({ again: true, change: r.change })]); return;
  }
  await inTx(db, async (tx) => {
    // A job that was delivered twice is recorded once.
    if ((await tx.query(`select status from monitoring_jobs where id = $1 for update`, [job.id])).rows[0]?.status !== "running") return;
    const rec = await recordReading(tx, { listingId: job.listing_id!, jobId: job.id, result: x.result, now: now(), retryAfterSeconds: x.retryAfterSeconds, channel: x.insight?.channel ?? null });
    await finish(tx, job, x, policy.retailer_id, rec.assessment.status, rec.assessment.checks);
  });
}

export async function finish(tx: pg.PoolClient, job: Job, x: Extraction, retailerId: string, status: ObservationStatus, checks: Check[] = [], listingId = job.listing_id) {
  const r = x.result, bad = ["extraction_failed", "blocked"].includes(status), method = r.method ?? "static";
  await tx.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, result_status = $3, duration_ms = $4, last_error = $5, listing_id = coalesce(listing_id, $6), retailer_id = $7 where id = $1`,
    [job.id, status === "extraction_failed" && isRetryable(r.reason) ? "dead" : bad ? "failed" : "succeeded", status, r.durationMs, r.reason, job.listing_id, retailerId]);
  await tx.query(`insert into extraction_metrics as m values ($1, ($6::timestamptz at time zone 'Australia/Sydney')::date, $2, $3, 1, $4, $5) on conflict (retailer_id, day, method, status) do update set runs = m.runs + 1, total_ms = m.total_ms + excluded.total_ms, total_confidence = m.total_confidence + excluded.total_confidence`, [retailerId, method, status, r.durationMs, r.confidence.score, new Date()]);
  if (bad || status === "price_changed_unexpectedly" || status === "unverified")
    await tx.query(`insert into extraction_diagnostics (job_id, listing_id, url, final_url, http_status, reason, detail) values ($1,$2,$3,$4,$5,$6,$7)`, [job.id, job.listing_id, r.url, r.finalUrl, x.httpStatus, r.reason, JSON.stringify({ candidates: r.candidates, confidence: r.confidence, notes: r.notes, product: r.product, checks, adapter: `${r.adapterId} ${r.adapterVersion}`, method: r.method, readiness: x.insight?.readiness ?? null, browser_ms: x.insight?.browserMs ?? null })]);
  await tx.query(bad ? `update retailer_adapters set last_failure_at = now(), last_failure_reason = $2 where retailer_id = $1` : `update retailer_adapters set last_success_at = now(), version = $2 where retailer_id = $1`, [retailerId, bad ? r.reason : r.adapterVersion]);
  // Some stores publish how long to wait between visits. A longer wait than ours is kept.
  if (x.insight?.crawlDelay) await tx.query(`update retailer_access_policies set min_delay_seconds = $2 where retailer_id = $1 and min_delay_seconds < $2`, [retailerId, x.insight.crawlDelay]);
  // A page whose price came from a feed or a provider was not visited, unless the store was tried first.
  const visit = x.visit ?? (["feed", "provider"].includes(x.insight?.channel ?? "") ? null : x), kind = categorise(r, status, checks);
  await countSources(tx, retailerId, x); await recordFailure(tx, { retailerId, listingId, category: kind, reason: r.reason, method: x.insight?.channel ?? null });
  if (x.visit?.result.status === "blocked") await refused(tx, retailerId, x.visit.result.reason, x.visit.retryAfterSeconds, r.url);
  // A refusal applies to the whole site, so every product there waits.
  if (status === "blocked") await refused(tx, retailerId, r.reason, x.retryAfterSeconds, r.url);
  await learn(tx, { jobId: job.id, retailerId, listingId, x, status, checks, visited: !!visit && !x.visit });
}

/** Pages that can't be followed as they are: the link is wrong, or the customer has to choose an option first. */
const NOT_FOLLOWED = ["unsafe_url", "unsupported_content", "not_found", "not_a_product_page", "variant_required", "variant_not_found"];
/** A name for a page we couldn't read, from its own address. */
const nameFrom = (url: string) => { const u = new URL(url), last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "").replace(/\.(html?|aspx?|php)$/i, "").replace(/[-_+]+/g, " ").trim(); return (/[a-z]{3}/i.test(last) ? last.charAt(0).toUpperCase() + last.slice(1) : u.hostname.replace(/^www\./, "")).slice(0, 200); };

/** The store's record, made the first time somebody tracks a page there. */
async function storeFor(tx: pg.PoolClient, domain: string, url: string, version: string | null): Promise<Policy> {
  await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`retailer:${domain}`]);
  const known = await byDomain(tx, domain); if (known) return known;
  const id = (await tx.query(`insert into retailers (name, homepage) values ($1, $2) returning id`, [domain, `https://${new URL(url).hostname}`])).rows[0].id;
  await tx.query(`insert into retailer_domains values ($1, $2)`, [domain, id]);
  await tx.query(`insert into retailer_access_policies (retailer_id) values ($1)`, [id]);
  await tx.query(`insert into retailer_adapters (retailer_id, adapter_id, version) values ($1, $2, $3)`, [id, adapterFor(url).id, version]);
  await tx.query(`select private.raise_task('new_store', $1, $2, null, null, $3, $4, null, '{}')`, [`store:${id}`, id, domain, url]);
  return (await byDomain(tx, domain))!;
}
export const listingFor = async (tx: pg.PoolClient, retailerId: string, c: { url: string; variantKey: string }, label: string | null, title: string | null): Promise<string> =>
  (await tx.query(`insert into product_listings (retailer_id, url, variant_key, variant_label, title) values ($1,$2,$3,$4,$5) on conflict (url, variant_key) do update set variant_label = coalesce(excluded.variant_label, product_listings.variant_label) returning id`, [retailerId, c.url, c.variantKey, label, title?.slice(0, 300) ?? null])).rows[0].id;

/** Reasons that mean the store itself said no, or that we may not visit it. */
const REFUSALS = ["policy_restricted", "access_denied", "challenge", "login_required", "rate_limited", "blocked_recently"];
/** Whether prices are looked for through a search service. False until its migration is installed. */
const searches = async (db: pg.Pool) => (await db.query(`select to_regprocedure('public.research_on()') is not null as ok`)).rows[0].ok && (await db.query(`select public.research_on() as ok`)).rows[0].ok as boolean;

async function runPreview(db: pg.Pool, job: Job, extract: Extractor, now: () => Date, download?: Downloader) {
  const v = (await db.query(`select * from url_previews where id = $1`, [job.preview_id])).rows[0];
  if (!v || v.status !== "pending") { await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now() where id = $1`, [job.id]); return; }
  const end = async (status: "ready" | "failed", result: { reason?: string | null; title?: string | null } & Record<string, unknown>, listingId: string | null) => {
    let tracked: string | null = null;
    if (v.track && listingId) try { tracked = (await db.query(`select private.follow_link($1, $2, $3) as id`, [v.id, listingId, result.title || nameFrom(v.url)])).rows[0].id; }
    catch (e) { const m = (e as Error).message; if (!["limit_products", "limit_listings", "no_active_plan"].includes(m)) throw e; status = "failed"; result = { ...result, reason: m }; }
    // The page can't be read, so a search for its price follows by itself.
    if (status === "failed" && tracked && await searches(db)) result = { ...result, searching: true };
    if (status === "failed" && tracked && listingId && [...REFUSALS, "robots_disallowed"].includes(result.reason ?? "")) { const model = await looksElsewhere(db, listingId); if (model !== undefined) result = { ...result, elsewhere: model }; }
    await db.query(`update url_previews set status = $2, result = $3, listing_id = $4, finished_at = now() where id = $1`, [v.id, tracked ? "accepted" : status, JSON.stringify({ ...result, tracked }), listingId]);
    await db.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, listing_id = coalesce(listing_id, $3) where id = $1 and status = 'running'`, [job.id, status === "ready" ? "succeeded" : "failed", listingId]);
  };
  let c: { url: string; variantKey: string };
  try { c = canonicalUrl(v.url, v.variant_key); } catch { return end("failed", { reason: "unsafe_url" }, null); }
  const domain = getDomain(c.url);
  if (!domain) return end("failed", { reason: "unsafe_url" }, null);
  let policy = await byDomain(db, domain);
  /** Follows a page nobody may open now, so its state is shown and checks start by themselves once the store allows them. */
  const closed = async (reason: "policy_restricted" | "blocked_recently", more: object = {}) => {
    const id = !v.track ? null : await inTx(db, async (tx) => {
      const store = await storeFor(tx, domain, c.url, null), l = await listingFor(tx, store.retailer_id, c, null, null);
      await tx.query(`update product_listings set last_status = 'blocked', last_reason = $2, next_check_at = coalesce(next_check_at, now()) where id = $1 and last_status is null`, [l, reason]); return l;
    });
    // The store may not be visited, but a feed or a data provider may cover this product.
    if (id && policy === undefined) policy = await byDomain(db, domain);
    if (id && policy?.enabled) {
      const x = await acquire(db, policy, { id, url: c.url, variantKey: c.variantKey, currentCents: null }, extract, { mayVisit: false, download });
      if (x?.result.amountCents) { await inTx(db, async (tx) => { const rec = await recordReading(tx, { listingId: id, jobId: job.id, result: x.result, now: now(), channel: x.insight?.channel ?? null }); await finish(tx, job, x, policy!.retailer_id, rec.assessment.status, rec.assessment.checks, id); }); return end("ready", await summary(db, id, x.result), id); }
    }
    return end("failed", { reason, retailer: policy?.name ?? domain, ...more }, id);
  };
  if (policy ? !policy.may_check || !policy.enabled : !(await db.query(`select private.may_check('unreviewed') as ok`)).rows[0].ok) return closed("policy_restricted");
  if (policy?.blocked_until && policy.blocked_until > new Date()) return closed("blocked_recently", { until: policy.blocked_until });

  // Somebody may already track this page. A reading from the last few minutes saves the store a visit.
  const known = (await db.query(`select * from product_listings where url = $1 and variant_key = $2`, [c.url, c.variantKey])).rows[0];
  if (known?.last_confirmed_at && known.last_status === "confirmed" && now().getTime() - known.last_confirmed_at.getTime() < 10 * 60_000) return end("ready", await summary(db, known.id, null), known.id);

  const again = job.attempts > 1, first = { url: c.url, variantKey: c.variantKey || null, allowBrowser: true, order: ["page", "browser"] as VisitMethod[], compare: true, patient: again };
  const x = policy ? (await acquire(db, policy, { id: known?.id ?? null, url: c.url, variantKey: c.variantKey, currentCents: known?.current_cents ?? null, identity: known?.identity }, extract, { mayVisit: true, again, download, saved: (await knowledgeOf(db, policy.retailer_id)).saved }))! : await extract(first);
  const r = x.result;
  if (isRetryable(r.reason) && r.amountCents === null && (await retryOrBury(db, job, r.reason!, false))) return;
  const follow = r.amountCents !== null || (v.track && !NOT_FOLLOWED.includes(r.reason ?? ""));
  if (!follow) {
    if (policy) await inTx(db, (tx) => finish(tx, job, x, policy!.retailer_id, r.status));
    // A page that shows a product but no clear price, at a store nobody has added, is worth a person's look.
    else if (["no_price", "ambiguous_price"].includes(r.reason ?? "") && r.product.name) await db.query(`select private.raise_task('new_store', $1, null, null, null, $2, $3, $4, $5)`, [`domain:${domain}`, domain, c.url, r.reason, JSON.stringify({ title: r.product.name })]);
    return end("failed", { reason: r.reason ?? "no_price", status: r.status, variants: r.variants.slice(0, 50), title: r.product.name, retailer: policy?.name ?? domain }, null);
  }
  const listingId = await inTx(db, async (tx) => {
    policy = await storeFor(tx, domain, c.url, r.adapterVersion);
    const id = await listingFor(tx, policy.retailer_id, c, r.variants.find((o) => o.key === r.variantKey)?.label ?? null, r.product.name);
    const rec = await recordReading(tx, { listingId: id, jobId: job.id, result: r, now: now(), retryAfterSeconds: x.retryAfterSeconds, channel: x.insight?.channel ?? null });
    // The preview job keeps no listing until it ends, so it cannot collide with a scheduled check.
    await finish(tx, job, x, policy.retailer_id, rec.assessment.status, rec.assessment.checks, id);
    return id;
  });
  if (r.amountCents === null) return end("failed", { reason: r.reason ?? "no_price", status: r.status, title: r.product.name, retailer: policy?.name ?? domain }, listingId);
  await end("ready", await summary(db, listingId, r), listingId);
}

async function summary(db: pg.Pool, listingId: string, r: ExtractionResult | null) {
  const l = (await db.query(`select l.*, rt.name as retailer, p.name as product_name, p.brand, p.model, p.image_url,
      (select row_to_json(o) from (select status, amount_cents, currency, original_cents, stock, confidence, observed_at from price_observations where listing_id = l.id and amount_cents is not null and channel is distinct from 'search' order by observed_at desc limit 1) o) as latest,
      (select count(*)::int from product_listings x where x.product_id = l.product_id and x.id <> l.id) as others
    from product_listings l join retailers rt on rt.id = l.retailer_id left join products p on p.id = l.product_id where l.id = $1`, [listingId])).rows[0];
  return { retailer: l.retailer, title: l.title, brand: l.brand, model: l.model, image_url: l.image_url, product: l.product_name, match_confidence: l.match_confidence, match_basis: l.match_basis, other_retailers: l.others,
    variant_label: l.variant_label, latest: l.latest, reason: r?.reason ?? null, variants: r?.variants.slice(0, 50) ?? [], shared: r === null };
}
