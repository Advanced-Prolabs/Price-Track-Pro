import type pg from "pg";
import { analyse, modelsOf, parseGoogle, RESEARCH_LIMITS, searchQueries, targetFrom, type Candidate, type Research, type ResearchState, type SearchHit, type SearchTarget } from "@ptp/engine";
import { inTx, retryOrBury, type Job } from "./jobs";
import { raiseAlerts, type ListingRow } from "./record";

/** A permitted search service. It answers with what its index holds. It is never pointed at a page to open. */
export interface SearchProvider { name: string; /** What customers read. */ label: string; search(q: { query: string; site: string | null }): Promise<unknown>; read(body: unknown, query: string, now: Date): SearchHit[] }

/**
 * Google's Agent Search with a basic website data store: Google's own search index, limited to the stores that the
 * account's owner listed in it. It answers over an official address with a key, and needs no ownership of the sites.
 */
export function googleSearch(app: string, key: string, get: typeof fetch = fetch): SearchProvider {
  if (!/^projects\/[\w-]+\/locations\/(global|us|eu)\/collections\/default_collection\/(engines|dataStores)\/[\w-]+$/.test(app)) throw new Error("SEARCH_GOOGLE_APP must look like projects/PROJECT/locations/global/collections/default_collection/engines/APP");
  const config = `${app}/servingConfigs/default_search`;
  return { name: "google", label: "Google Search", read: parseGoogle, search: async ({ query, site }) => {
    const r = await get(`https://discoveryengine.googleapis.com/v1/${config}:searchLite`, { method: "POST", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ servingConfig: config, query, pageSize: 10, params: { user_country_code: "AU" }, contentSearchSpec: { snippetSpec: { returnSnippet: true } }, ...(site ? { filter: `siteSearch:"https://${site}"` } : {}) }) });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${((await r.json().catch(() => null)) as { error?: { status?: string } } | null)?.error?.status ?? ""}`.trim());
    return r.json();
  } };
}
export const searchFromEnv = (e: NodeJS.ProcessEnv): SearchProvider | null => (e.SEARCH_GOOGLE_APP && e.SEARCH_GOOGLE_KEY ? googleSearch(e.SEARCH_GOOGLE_APP.trim(), e.SEARCH_GOOGLE_KEY.trim()) : null);

const MAX_QUERIES = 4;
class Spent extends Error {}
const number = async (db: pg.Pool, k: string, d: number) => Number((await db.query(`select private.setting($1, $2)::text as v`, [k, String(d)])).rows[0].v);

/** One question. A recent answer to the same question is used again, and every question sent is written down first. */
async function ask(db: pg.Pool, p: SearchProvider, o: { query: string; site: string; listing: string; job: string; fresh: boolean; cacheHours: number; monthly: number }, now: Date): Promise<SearchHit[]> {
  if (!o.fresh) {
    const old = (await db.query(`select hits, requested_at from search_requests where provider = $1 and query = $2 and site = $3 and status = 'ok' and hits is not null and requested_at > now() - make_interval(hours => $4) order by requested_at desc limit 1`, [p.name, o.query, o.site, o.cacheHours])).rows[0];
    // Dates such as "3 days ago" are read as of the day of the answer.
    if (old) return p.read(old.hits, o.query, old.requested_at);
  }
  const id = (await db.query(`insert into search_requests (listing_id, job_id, provider, query, site) select $1, $2, $3, $4, $5 where (select count(*) from search_requests where provider = $3 and requested_at >= date_trunc('month', now(), 'America/Los_Angeles')) < $6 returning id`, [o.listing, o.job, p.name, o.query, o.site, o.monthly])).rows[0]?.id;
  if (!id) throw new Spent("the month's search allowance is used up");
  const t = Date.now();
  try {
    const body = await p.search({ query: o.query, site: o.site }), hits = p.read(body, o.query, now);
    await db.query(`update search_requests set status = 'ok', results = $2, hits = $3, ms = $4 where id = $1`, [id, hits.length, JSON.stringify(body).length < 400_000 ? JSON.stringify(body) : null, Date.now() - t]);
    return hits;
  } catch (e) { await db.query(`update search_requests set status = 'failed', error = $2, ms = $3 where id = $1`, [id, (e as Error).message.slice(0, 200), Date.now() - t]); throw e; }
}

/** Looks for the price of one listing and records what was found, without ever calling it confirmed. */
export async function runResearch(db: pg.Pool, job: Job, provider: SearchProvider | null | undefined, now: () => Date): Promise<void> {
  const l = (await db.query(`select l.*, r.name as retailer, p.name as product_name, p.brand, p.model, p.colour, p.size, (select m.name from monitored_listings ml join monitored_products m on m.id = ml.monitored_product_id where ml.listing_id = l.id order by m.created_at limit 1) as watched_name, ap.access <> 'disabled' and ra.enabled as open
    from product_listings l join retailers r on r.id = l.retailer_id join retailer_access_policies ap on ap.retailer_id = r.id join retailer_adapters ra on ra.retailer_id = r.id left join products p on p.id = l.product_id where l.id = $1`, [job.listing_id])).rows[0];
  if (!provider || !l?.open) return void (await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now(), locked_until = null, last_error = $2 where id = $1`, [job.id, provider ? "retailer switched off" : "no search service is set up"]));
  const id = l.identity ?? {}, name = l.title ?? id.name ?? l.product_name ?? l.watched_name, models = modelsOf({ ...id, gtins: [], name });
  const target = targetFrom({ url: l.url, retailer: l.retailer, name, brand: id.brand ?? l.brand, model: id.model ?? l.model ?? id.mpn ?? models[0], colour: id.colour ?? l.colour, size: id.size ?? l.size, directCents: l.owner_id ? null : l.current_cents });
  const [monthly, hours, show, alertAt] = await Promise.all([number(db, "research_monthly_requests", 9000), number(db, "research_hours", 24), number(db, "research_min_confidence", 60), number(db, "research_alert_confidence", 95)]);
  const limits = { ...RESEARCH_LIMITS, show, strong: Math.max(show, RESEARCH_LIMITS.strong) }, site = new URL(l.url).hostname, hits: SearchHit[] = [], asked: string[] = [];
  let found: Research | null = null, error: string | null = null;
  // One exact question is often enough. The next is asked only while the answer is missing or weak.
  for (const query of searchQueries(target).slice(0, MAX_QUERIES)) {
    try { hits.push(...(await ask(db, provider, { query, site, listing: l.id, job: job.id, fresh: job.payload?.manual === true, cacheHours: hours, monthly }, now()))); asked.push(query); }
    catch (e) { error = (e as Error).message; if (e instanceof Spent || !asked.length) break; continue; }
    found = analyse(hits, target, now(), limits); if (found.best && found.best.score >= limits.strong) break;
  }
  if (!asked.length && !(error && /allowance/.test(error)) && (await retryOrBury(db, job, `search: ${error ?? "nothing to ask"}`, false))) return;
  const state: ResearchState = !asked.length ? (error ? "GOOGLE_SEARCH_UNAVAILABLE" : "RESEARCH_FAILED") : found!.state;
  await inTx(db, (tx) => save(tx, { job, listing: l, target, provider, state, found, asked, error, at: now(), show, alertAt }));
}

interface Outcome { job: Job; listing: ListingRow & { research: { price?: { cents: number; at: string; evidence: string } } | null; owner_id: string | null }; target: SearchTarget; provider: SearchProvider; state: ResearchState; found: Research | null; asked: string[]; error: string | null; at: Date; show: number; alertAt: number }
const brief = (c: Candidate) => ({ url: c.url, title: c.title, snippet: c.snippet, query: c.query, dated: c.dated, cents: c.cents, currency: c.currency, score: c.score, match: c.match, why: c.matchReasons, rejected: c.rejected });

async function save(tx: pg.PoolClient, o: Outcome) {
  // A job that was delivered twice is recorded once.
  if ((await tx.query(`select status from monitoring_jobs where id = $1 for update`, [o.job.id])).rows[0]?.status !== "running") return;
  const l = (await tx.query(`select * from product_listings where id = $1 for update`, [o.listing.id])).rows[0] as Outcome["listing"], b = o.state === "FOUND" ? o.found!.best! : null, at = o.at.toISOString(), shown = !!b && b.score >= o.show;
  const candidates = (o.found?.candidates ?? []).slice(0, 20).map(brief), was = l.research?.price ?? null;
  let observation: string | null = null;
  if (b) {
    const last = (await tx.query(`select id, amount_cents, original_cents, stock, signals ->> 'evidence' as evidence from price_observations where listing_id = $1 and channel = 'search' and observed_at > $2::timestamptz - interval '20 hours' order by observed_at desc limit 1`, [l.id, at])).rows[0];
    // The same finding within a day is the same observation. Only the time of the last search moves.
    if (last && last.amount_cents === b.cents && last.original_cents === b.originalCents && last.stock === b.stock && last.evidence === o.found!.evidence) observation = last.id;
    else observation = (await tx.query(`insert into price_observations (listing_id, retailer_id, product_id, job_id, observed_at, status, amount_cents, currency, original_cents, discount_pct, stock, confidence, method, adapter_id, adapter_version, variant_key, source_url, reason, signals, channel, provenance, price_type)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'api',$13,'1',$14,$15,$16,$17,'search',$18,$19) on conflict (job_id) do nothing returning id`,
      [l.id, l.retailer_id, l.product_id, o.job.id, at, shown ? "probable" : "unverified", b.cents, b.currency, b.originalCents, b.originalCents ? Math.round((1 - b.cents / b.originalCents) * 1000) / 10 : null, b.stock, b.score, `search:${o.provider.name}`, l.variant_key, b.url, null,
        JSON.stringify({ evidence: o.found!.evidence, provider: o.provider.name, query: b.query, searched_at: at, dated: b.dated, match: b.match, price_confidence: b.priceConfidence, parts: b.parts, notes: o.found!.notes }),
        JSON.stringify({ provider: o.provider.name, queries: o.asked, target: o.target, candidates }), b.originalCents ? "promotional" : "regular"])).rows[0]?.id ?? null;
  } else await tx.query(`insert into extraction_diagnostics (job_id, listing_id, url, reason, detail) values ($1, $2, $3, $4, $5)`, [o.job.id, l.id, l.url, o.state, JSON.stringify({ search: o.provider.name, queries: o.asked, error: o.error, notes: o.found?.notes ?? [], target: o.target, candidates })]);
  // A search that finds nothing leaves the earlier price with its own, older time.
  const price = shown ? { cents: b!.cents, currency: b!.currency, original_cents: b!.originalCents, stock: b!.stock, evidence: o.found!.evidence, confidence: b!.score, match: b!.match, price_confidence: b!.priceConfidence, at, dated: b!.dated, url: b!.url, title: b!.title, query: b!.query, source: o.provider.label } : was;
  await tx.query(`update product_listings set research = $2, title = coalesce(title, $3) where id = $1`, [l.id, JSON.stringify({ state: o.state === "FOUND" && !shown ? "UNVERIFIED" : o.state, at, queries: o.asked.length, price }), shown && b!.match >= 93 ? b!.title : null]);
  await tx.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, last_error = $3 where id = $1`, [o.job.id, o.asked.length ? "succeeded" : "failed", o.state === "FOUND" ? null : o.error ?? o.state]);
  // A price read at the store in the last day is stronger, so a search never speaks over it.
  const direct = !l.owner_id && l.last_confirmed_at && o.at.getTime() - l.last_confirmed_at.getTime() < 86_400_000;
  if (shown && observation && b!.score >= o.alertAt && b!.currency === "AUD" && !direct && was?.cents !== b!.cents)
    await raiseAlerts(tx, l, { observationId: observation, now: o.at, priceChanged: false, stockChanged: false, searched: { cents: b!.cents, previous: was?.cents ?? null } });
}
