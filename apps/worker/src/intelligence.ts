import type pg from "pg";
import {
  emptyIdentity, emptyResult, isRetryable, matchTemplate, parseConfig, reviewKind,
  type Check, type ExtractionResult, type FailureReason, type ObservationStatus, type PageStructure, type PageTest, type Proposal, type PublicData, type SourceMethod, type StockStatus,
} from "@ptp/engine";
import { inTx, policyFor, retryOrBury, type Extraction, type Extractor, type Job } from "./jobs";
import { recordReading } from "./record";
import { countSources, type Attempt } from "./sources";

/** What the price reader noticed about the page, besides the price. */
export interface Insight {
  crawlDelay?: number | null; channel?: SourceMethod | null; attempts?: Attempt[]; publicData?: PublicData | null;
  structure: PageStructure | null; readiness: { outcome: string; ms: number; signals: string[] } | null; browserMs: number; requests: number; bytes: number;
  shot: { data: string; width: number; height: number } | null; snapshot: string | null; proposal: Proposal | null; test: PageTest | null;
}
export interface SavedConfig { config: unknown; revision: number; approved: boolean }
export type Replayer = (q: { snapshot: string; variantKey?: string | null; saved?: SavedConfig | null; knownCents?: number | null; picked?: string | null; propose?: boolean }) => Promise<{ result: ExtractionResult; test: PageTest | null; proposal: Proposal | null }>;
type Db = pg.Pool | pg.PoolClient;

const LISTING_KINDS = ["ambiguous_price", "product_mismatch", "page_changed", "failed_extraction"];
const REFUSALS: (FailureReason | null)[] = ["challenge", "access_denied", "rate_limited"];

/** The approved way to read a store. */
export async function knowledgeOf(db: Db, retailerId: string): Promise<{ saved: SavedConfig | null }> {
  const k = (await db.query(`select v.config, v.revision from retailer_adapters ra left join retailer_adapter_versions v on v.id = ra.active_version_id and v.status = 'active' where ra.retailer_id = $1`, [retailerId])).rows[0];
  return { saved: k?.config ? { config: k.config, revision: k.revision, approved: true } : null };
}

/** The store said no. All its pages wait, a person is told, and after three refusals in a row checks stop until someone decides. */
export async function refused(tx: Db, retailerId: string, reason: FailureReason | null, retryAfter: number | null, url: string): Promise<void> {
  if (!REFUSALS.includes(reason)) return;
  // Each store has its own wait, and it doubles while the store keeps refusing. A wait the store itself gives is never shortened.
  await tx.query(`update retailer_access_policies ap set blocked_until = greatest(ap.blocked_until, now() + case when $2 then make_interval(secs => $3) else least(make_interval(hours => ap.cooldown_hours) * power(2, least(ra.refusals, 3)), interval '30 days') end)
    from retailer_adapters ra where ra.retailer_id = ap.retailer_id and ap.retailer_id = $1`, [retailerId, reason === "rate_limited", Math.max(retryAfter ?? 3600, 600)]);
  await tx.query(`insert into security_events (kind, severity, detail) values ('retailer_refused_access', 'warning', $1)`, [JSON.stringify({ retailer_id: retailerId, reason })]);
  if (reason === "rate_limited") return;
  const n = (await tx.query(`update retailer_adapters set refusals = refusals + 1 where retailer_id = $1 returning refusals`, [retailerId])).rows[0]?.refusals ?? 0;
  if (n >= 3) await tx.query(`update retailer_access_policies set access = 'restricted', review_note = 'The store refused three visits in a row, so checks were stopped. A person has to decide whether they may start again.' where retailer_id = $1 and access = 'unreviewed'`, [retailerId]);
  await tx.query(`select private.raise_task('restricted_access', $1, $2, null, null, null, $3, $4, $5)`, [`store:${retailerId}`, retailerId, url, reason, JSON.stringify({ refusals: n })]);
}

interface Seen { jobId: string; retailerId: string; listingId: string | null; x: Extraction; status: ObservationStatus; checks: Check[]; /** False when a feed or a provider gave the price and the store was left alone. */ visited?: boolean }
/** Adds one visit to the totals. A discovery or a test counts as a visit, but not as a price reading. */
export async function countVisit(tx: Db, retailerId: string, x: Extraction, c: { visited?: boolean } & Partial<Record<"runs" | "confirmed" | "misses" | "identity" | "currency" | "structure" | "restricted" | "failed" | "confidence", number>> = {}) {
  const i = x.insight, v = [c.runs, c.confirmed, c.misses, c.identity, c.currency, c.structure, c.restricted, c.failed, +(c.visited !== false), i && i.browserMs > 0 ? 1 : 0, Math.round(x.result.durationMs), Math.round(i?.browserMs ?? 0), Math.round(i?.bytes ?? 0), c.confidence].map((n) => n ?? 0);
  const cols = "runs, confirmed, selector_misses, identity_mismatches, currency_mismatches, structure_changes, restrictions, failures, visits, browser_visits, total_ms, browser_ms, bytes, total_confidence";
  await tx.query(`insert into adapter_health_daily as h (retailer_id, day, ${cols}) values ($1, (now() at time zone 'Australia/Sydney')::date, ${v.map((_, k) => `$${k + 2}`).join(",")})
    on conflict (retailer_id, day) do update set ${cols.split(", ").map((k) => `${k} = h.${k} + excluded.${k}`).join(", ")}`, [retailerId, ...v]);
}

/**
 * Learns from one ordinary reading, in the same transaction. Only a confirmed reading teaches anything about how a
 * store works. Prices that customers type are never used.
 */
export async function learn(tx: Db, o: Seen): Promise<void> {
  const { x, retailerId } = o, r = x.result, s = x.insight?.structure ?? null, confirmed = o.status === "confirmed", bad = (n: string) => o.checks.some((c) => c.name === n && !c.passed);
  const miss = r.selectors.tried > 0 && r.selectors.matched === 0 && r.status !== "blocked" && r.reason !== "not_found";
  const known = s ? (await tx.query(`select fingerprint, features from page_templates where retailer_id = $1 order by last_seen_at desc limit 20`, [retailerId])).rows as PageStructure[] : [];
  const changed = !!s && r.reason !== "not_a_product_page" && matchTemplate(s, known).changed;
  if (s && confirmed) await tx.query(`insert into page_templates as t (retailer_id, fingerprint, features) select $1, $2, $3 where (select count(*) from page_templates where retailer_id = $1) < 40 or exists (select 1 from page_templates where retailer_id = $1 and fingerprint = $2)
    on conflict (retailer_id, fingerprint) do update set seen = t.seen + 1, last_seen_at = now()`, [retailerId, s.fingerprint, s.features]);
  await countVisit(tx, retailerId, x, o.status === "product_unavailable" ? { visited: o.visited } : {
    visited: o.visited,    runs: 1, confirmed: +confirmed, misses: +miss, identity: +bad("same_product"), currency: +(bad("same_currency") || bad("currency_known")), structure: +changed, restricted: +(o.status === "blocked"), failed: +(o.status === "extraction_failed"), confidence: r.confidence.score });

  if (o.visited === false) {
    if (confirmed) await tx.query(`update review_tasks set status = 'resolved', resolved_at = now(), resolution = 'Another permitted source gave the price' where status = 'open' and listing_id = $1 and kind = any ($2)`, [o.listingId, LISTING_KINDS]);
    else await reviewIfNeeded(tx, o, false);
    return;
  }
  if (confirmed) {
    // Three confirmed readings in a row that needed the browser: open it straight away for a week, then look again.
    if (r.method === "browser") await tx.query(`update retailer_adapters set refusals = 0, browser_needed = case when browser_needed >= 2 then 0 else browser_needed + 1 end, prefer_browser_until = case when browser_needed >= 2 and coalesce(prefer_browser_until, '-infinity') < now() then now() + interval '7 days' else prefer_browser_until end where retailer_id = $1`, [retailerId]);
    else await tx.query(`update retailer_adapters set refusals = 0, browser_needed = 0, prefer_browser_until = null where retailer_id = $1`, [retailerId]);
    await tx.query(`update review_tasks set status = 'resolved', resolved_at = now(), resolution = 'The price was read correctly again' where status = 'open' and (listing_id = $1 and kind = any ($2) or retailer_id = $3 and kind = 'restricted_access')`, [o.listingId, LISTING_KINDS, retailerId]);
  }
  await reviewIfNeeded(tx, o, changed);
  const shot = x.insight?.shot;
  if (shot && o.listingId && !confirmed && o.status !== "blocked") await tx.query(`insert into diagnostic_shots (retailer_id, listing_id, job_id, day, image) select $1, $2, $3, (now() at time zone 'Australia/Sydney')::date, decode($4, 'base64') where octet_length($4) < 1900000
    on conflict (listing_id, day) do update set image = excluded.image, job_id = excluded.job_id, created_at = now()`, [retailerId, o.listingId, o.jobId, shot.data]);
  await assessHealth(tx, retailerId);
  if (confirmed && o.listingId) await improve(tx, retailerId, o.listingId, r.url, miss);
}

async function reviewIfNeeded(tx: Db, o: Seen, pageChanged: boolean) {
  if (!o.listingId) return;
  const l = (await tx.query(`select l.last_confirmed_at is null as never, (select count(*)::int from price_observations o where o.listing_id = l.id and o.channel is distinct from 'search' and o.observed_at > coalesce(l.last_confirmed_at, '-infinity')) as since from product_listings l where id = $1`, [o.listingId])).rows[0], r = o.x.result;
  const kind = reviewKind(r, { status: o.status, checks: o.checks, needsRecheck: false }, { pageChanged, failures: l?.since ?? 0, neverConfirmed: l?.never });
  // A refusal belongs to the store and is raised once for all its pages, in `refused`.
  if (!kind || (kind === "restricted_access" && REFUSALS.includes(r.reason))) return;
  const store = kind === "restricted_access";
  await tx.query(`select private.raise_task($1, $2, $3, $4, null, null, $5, $6, $7)`, [kind, store ? `store:${o.retailerId}` : `listing:${o.listingId}`, o.retailerId, store ? null : o.listingId, r.url, r.reason ?? o.status,
    JSON.stringify({ job_id: o.jobId, cents: r.amountCents, confidence: r.confidence.score, notes: r.notes.slice(0, 6), failed_checks: o.checks.filter((c) => !c.passed), readiness: o.x.insight?.readiness?.outcome ?? null })]);
}

/** Rates how well a store is being read, over the last seven days. */
async function assessHealth(tx: Db, retailerId: string) {
  await tx.query(`with h as (select coalesce(sum(runs), 0) as n, coalesce(sum(confirmed), 0) as ok, coalesce(sum(selector_misses), 0) as miss, coalesce(sum(structure_changes), 0) as changed, coalesce(sum(restrictions), 0) as no
      from adapter_health_daily where retailer_id = $1 and day > (now() at time zone 'Australia/Sydney')::date - 7), x as (select case
      when n < 3 then array['unknown', null] when no >= 3 or no * 2 > n then array['poor', 'the store refuses visits'] when miss >= 3 and miss * 3 >= n then array['poor', 'the saved price location is missing on ' || miss || ' of ' || n || ' readings']
      when ok * 2 < n then array['poor', 'only ' || ok || ' of ' || n || ' readings were confirmed'] when ok * 5 < n * 4 then array['watch', ok || ' of ' || n || ' readings were confirmed']
      when changed >= 2 then array['watch', 'the store is changing its page design'] else array['good', null] end as v from h)
    update retailer_adapters set health = v[1], health_reason = v[2] from x where retailer_id = $1 and (health, health_reason) is distinct from (v[1], v[2])`, [retailerId]);
}

/** After a confirmed reading: study a store that has no saved rules, repair rules that stopped matching, and finish tests that lack pages. */
async function improve(tx: Db, retailerId: string, listingId: string, url: string, miss: boolean) {
  const v = (await tx.query(`select (select count(*)::int from retailer_adapter_versions where retailer_id = $1) as n, (select id from retailer_adapter_versions where retailer_id = $1 and status = 'active') as active,
      (select id from retailer_adapter_versions w where retailer_id = $1 and status = 'proposed' and source_url is distinct from $2 and (select count(distinct url) from adapter_tests t where t.version_id = w.id) < 5 and not exists (select 1 from adapter_tests t where t.version_id = w.id and t.url = $2) order by revision desc limit 1) as thin,
      exists (select 1 from retailer_adapter_versions where retailer_id = $1 and status in ('proposed', 'testing', 'tested')) as pending, private.setting('auto_discovery', 'true') = 'true' as auto,
      exists (select 1 from monitoring_jobs where kind = 'discover' and retailer_id = $1 and created_at > now() - interval '3 days') as tried,
      (select coalesce(sum(selector_misses), 0)::int from adapter_health_daily where retailer_id = $1 and day > (now() at time zone 'Australia/Sydney')::date - 3) as misses`, [retailerId, url])).rows[0];
  if (v.thin) { await tx.query(`select private.queue_tests($1, array[$2])`, [v.thin, url]); return; }
  const origin = v.active ? (miss && v.misses >= 3 ? "repair" : null) : v.n === 0 ? "discovery" : null;
  if (origin && v.auto && !v.pending && !v.tried) await tx.query(`insert into monitoring_jobs (kind, retailer_id, priority, max_attempts, payload) values ('discover', $1, 90, 2, $2)`, [retailerId, JSON.stringify({ url, listing_id: listingId, origin })]);
}

export const end = (db: Db, job: Job, status: "succeeded" | "failed" | "cancelled", o: { ms?: number; error?: string | null; result?: ObservationStatus; retailerId?: string } = {}) =>
  db.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, duration_ms = $3, last_error = $4, result_status = $5, retailer_id = coalesce(retailer_id, $6) where id = $1 and status = 'running'`, [job.id, status, o.ms ?? null, o.error ?? null, o.result ?? null, o.retailerId ?? null]);

/** Studies one page and saves a suggestion for reading the store. The suggestion is not used until it is tested and approved. */
export async function runDiscovery(db: pg.Pool, job: Job, extract: Extractor, replay?: Replayer): Promise<void> {
  const p = job.payload as { url?: string; page_id?: string; origin?: "discovery" | "repair"; by?: string };
  let retailerId = job.retailer_id, url = p.url ?? "", proposal: Proposal | null, x: Extraction | null = null;
  if (p.page_id) {
    // An operator has already shown where the price is, on a page that was saved while they looked at it.
    const pg_ = (await db.query(`select * from adapter_test_pages where id = $1`, [p.page_id])).rows[0]; if (!pg_ || !replay) return void (await end(db, job, "cancelled", { error: "page not found" }));
    retailerId = pg_.retailer_id; url = pg_.url;
    proposal = (await replay({ snapshot: pg_.snapshot.toString("base64"), variantKey: pg_.variant_key || null, knownCents: pg_.expected_cents, picked: pg_.picked_selector, propose: true })).proposal;
  } else {
    const policy = retailerId ? await policyFor(db, "r.id = $1", retailerId) : undefined;
    if (!policy?.may_check || !policy.enabled) return void (await end(db, job, "cancelled", { error: "retailer switched off" }));
    x = await extract({ url, variantKey: null, allowBrowser: policy.allow_browser, mode: "discover" });
    if (isRetryable(x.result.reason) && x.result.amountCents === null && (await retryOrBury(db, job, x.result.reason!, false))) return;
    proposal = x.insight?.proposal ?? null;
  }
  const checked = proposal ? parseConfig(proposal.config) : null;
  await inTx(db, async (tx) => {
    if (x) { await countVisit(tx, retailerId!, x); if (x.result.status === "blocked") await refused(tx, retailerId!, x.result.reason, x.retryAfterSeconds, url); }
    if (proposal && checked && !checked.problems.length) await tx.query(`select private.add_version($1, $2, $3, $4, $5, $6)`, [retailerId, p.page_id ? "operator" : p.origin ?? "discovery", JSON.stringify(checked.config), proposal.basis, url, p.by ?? null]);
    else if (x?.result.status !== "blocked") await tx.query(`select private.raise_task('new_store', $1, $2, null, null, null, $3, $4, $5)`, [`store:${retailerId}`, retailerId, url, x?.result.reason ?? "no_suggestion", JSON.stringify({ title: x?.result.product.name ?? null, cents: x?.result.amountCents ?? null, candidates: x?.result.candidates.slice(0, 20) ?? [] })]);
    await end(tx, job, proposal ? "succeeded" : "failed", { ms: x?.result.durationMs, error: proposal ? null : x?.result.reason ?? "no suggestion", result: x?.result.status, retailerId: retailerId! });
  });
}

/** Tries a version on one page: a saved one that a person labelled, or one at the store. */
export async function runAdapterTest(db: pg.Pool, job: Job, extract: Extractor, replay?: Replayer): Promise<void> {
  const t = (await db.query(`select t.*, v.config, v.revision, v.retailer_id, v.status as version_status, p.snapshot, p.expected_cents as known from adapter_tests t join retailer_adapter_versions v on v.id = t.version_id left join adapter_test_pages p on p.id = t.page_id where t.id = $1`, [job.subject_id])).rows[0];
  if (!t || t.status !== "queued" || t.version_status === "rejected") return void (await end(db, job, "cancelled"));
  const saved = { config: t.config, revision: t.revision, approved: false }, variantKey = t.variant_key || null;
  let test: PageTest | null, r: ExtractionResult, x: Extraction | null = null;
  if (t.page_id) { if (!replay) throw new Error("replay is not available"); const y = await replay({ snapshot: t.snapshot.toString("base64"), variantKey, saved, knownCents: t.known }); test = y.test; r = y.result; }
  else {
    const policy = await policyFor(db, "r.id = $1", t.retailer_id);
    if (!policy?.may_check || !policy.enabled) { await inTx(db, async (tx) => { await tx.query(`update adapter_tests set status = 'unproven', reason = 'the store is switched off', finished_at = now() where id = $1`, [t.id]); await tx.query(`select private.settle_version($1)`, [t.version_id]); await end(tx, job, "cancelled", { error: "retailer switched off" }); }); return; }
    x = await extract({ url: t.url, variantKey, allowBrowser: policy.allow_browser, saved, mode: "test" });
    if (isRetryable(x.result.reason) && x.result.amountCents === null && (await retryOrBury(db, job, x.result.reason!, false))) return;
    test = x.insight?.test ?? null; r = x.result;
  }
  await inTx(db, async (tx) => {
    if (x) { await countVisit(tx, t.retailer_id, x); if (r.status === "blocked") await refused(tx, t.retailer_id, r.reason, x.retryAfterSeconds, t.url); }
    const status = test?.passed === true ? "passed" : test?.passed === false ? "failed" : "unproven";
    await tx.query(`update adapter_tests set status = $2, cents = $3, expected_cents = $4, reason = $5, method = $6, confidence = $7, duration_ms = $8, browser_ms = $9, finished_at = now() where id = $1`, [t.id, status, r.amountCents, test?.expected ?? null, test?.reason ?? r.reason ?? "the page could not be read", r.method, r.confidence.score, Math.round(r.durationMs), Math.round(x?.insight?.browserMs ?? 0)]);
    const s = (await tx.query(`select private.settle_version($1) as s`, [t.version_id])).rows[0].s;
    // The rules in use are replayed on saved pages after the reader changes. They stay in use, and a person decides.
    if (t.version_status === "active" && status === "failed") await tx.query(`select private.raise_task('adapter_update', $1, $2, null, $3, null, $4, 'regression', $5)`, [`regression:${t.version_id}`, t.retailer_id, t.version_id, t.url, JSON.stringify({ expected: test?.expected ?? null, cents: r.amountCents, why: test?.reason ?? r.reason })]);
    else if (t.version_status === "active" && !["testing", "failed"].includes(s)) await tx.query(`update review_tasks set status = 'resolved', resolved_at = now(), resolution = 'Every saved page is read correctly again' where status in ('open', 'in_progress') and kind = 'adapter_update' and subject = $1`, [`regression:${t.version_id}`]);
    if (s !== "testing" && t.version_status !== "active") await tx.query(`update review_tasks set reason = $2, last_seen_at = now() where version_id = $1 and status in ('open', 'in_progress')`, [t.version_id, s]);
    await end(tx, job, "succeeded", { ms: r.durationMs, result: r.status, retailerId: t.retailer_id });
  });
}

/** A price a person saw at the store. It is recorded as theirs, and passes the same checks as any other reading. */
export async function runHumanPrice(db: pg.Pool, job: Job, now: () => Date): Promise<void> {
  const p = job.payload as { cents: number; stock?: StockStatus; by?: string; why?: string; seen_at?: string; via?: string; reference?: string | null };
  await inTx(db, async (tx) => {
    const l = (await tx.query(`select url, variant_key, identity, retailer_id, last_checked_at from product_listings where id = $1`, [job.listing_id])).rows[0];
    // The time it was seen counts, unless a later check has already been recorded.
    const at = p.seen_at ? new Date(p.seen_at) : now(), seen = l.last_checked_at && at < l.last_checked_at ? now() : at;
    const result = emptyResult(l.url, "confirmed", null, { amountCents: p.cents, currency: "AUD", stock: p.stock ?? "unknown", method: "human", variantKey: l.variant_key || null, adapterId: "human", adapterVersion: "1", product: { ...emptyIdentity(), ...l.identity },
      confidence: { score: 95, signals: [{ source: "human", points: 95 }], agreement: 0, penalties: [] }, candidates: [{ amountCents: p.cents, currency: "AUD", kind: "current", source: "human", evidence: "entered by an administrator" }], notes: ["a person entered this price"] });
    const rec = await recordReading(tx, { listingId: job.listing_id!, jobId: job.id, result, now: seen, by: p.by ?? null, channel: "human", provenance: { via: p.via ?? "store_website", seen_at: p.seen_at ?? seen.toISOString(), reference: p.reference ?? null, note: p.why ?? null } });
    await countSources(tx, l.retailer_id, { result, httpStatus: null, retryAfterSeconds: null, insight: { structure: null, readiness: null, browserMs: 0, requests: 0, bytes: 0, shot: null, snapshot: null, proposal: null, test: null, attempts: [{ method: "human", ok: rec.assessment.status === "confirmed", reason: null, cents: p.cents, confidence: 95, ms: 0, agreed: null }] } });
    if (rec.assessment.status === "confirmed") await tx.query(`update review_tasks set status = 'resolved', resolved_at = now(), resolved_by = $3, resolution = 'A person entered the price' where listing_id = $1 and kind = any ($2) and status in ('open', 'in_progress')`, [job.listing_id, LISTING_KINDS, p.by ?? null]);
    await end(tx, job, "succeeded", { result: rec.assessment.status, retailerId: l.retailer_id });
  });
}
