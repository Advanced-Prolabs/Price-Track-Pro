import type pg from "pg";
import {
  canonicalUrl, emptyIdentity, emptyResult, parseFeed, planSources, readEndpoint, readItem, resultFromItem, slugOf, RECOVERY, isRefusal,
  type Currency, type FailureCategory, type FeedFormat, type FeedItem, type FeedMapping, type PublicData, type SourceMethod, type SourcePlan, type SourceStats, type VisitMethod,
} from "@ptp/engine";
import type { Extraction, ExtractionRequest, Extractor, Job, Policy } from "./jobs";

type Db = pg.Pool | pg.PoolClient;
export interface Attempt { method: SourceMethod; ok: boolean; reason: string | null; cents: number | null; confidence: number; ms: number; agreed: boolean | null; costCents?: number }
/** Fetches a feed or a provider's answer. `secret` is the name of a server setting, never its value. */
export type Downloader = (q: { url: string; secret: string | null; header: string; maxBytes: number }) => Promise<{ status: number; body: string }>;
export interface Page { id: string | null; url: string; variantKey: string; currentCents: number | null; identity?: { gtins?: string[]; sku?: string | null; name?: string | null } | null }
interface DataSource { id: string; kind: "feed" | "provider"; name: string; url: string; format: FeedFormat; mapping: FeedMapping; currency: Currency | null; secret_name: string | null; secret_header: string; daily_limit: number; price_per_call_cents: string; retailer_id: string | null }

/** Chooses how to read a page, from what has worked at its store. `again` widens the choice after a failed try. */
export async function choose(db: Db, policy: Policy, o: { mayVisit: boolean; hasFeed: boolean; hasProvider: boolean; again?: boolean }): Promise<SourcePlan & { publicData: PublicData | null }> {
  const { rows } = await db.query(`select rs.*, coalesce(sum(d.runs), 0)::int as runs, coalesce(sum(d.ok), 0)::int as ok, coalesce(round(sum(d.total_ms) / nullif(sum(d.runs), 0)), 0)::int as avg_ms from retailer_sources rs
    left join source_daily d on d.retailer_id = rs.retailer_id and d.method = rs.method and d.day > (now() at time zone 'Australia/Sydney')::date - 7 where rs.retailer_id = $1 group by rs.retailer_id, rs.method`, [policy.retailer_id]);
  const stats: SourceStats[] = rows.map((r) => ({ method: r.method, off: !r.enabled, runs: r.runs, ok: r.ok, avgMs: r.avg_ms, agreedAt: r.agreed_at, disagreedAt: r.disagreed_at, lastTriedAt: r.last_tried_at }));
  const publicData = (rows.find((r) => r.method === "public_data")?.detail?.platform ? rows.find((r) => r.method === "public_data")!.detail : null) as PublicData | null;
  const ask = { mayVisit: o.mayVisit, allowBrowser: policy.allow_browser, hasFeed: o.hasFeed, hasProvider: o.hasProvider, hasPublicData: !!publicData, stats };
  const p = planSources(ask); if (!o.again || !o.mayVisit) return { ...p, publicData };
  // The first try failed, so every permitted method is used, whatever its record.
  const off = (m: SourceMethod) => stats.some((s) => s.method === m && s.off), all = (["public_data", "page", "browser"] as VisitMethod[]).filter((m) => !off(m) && (m !== "public_data" || publicData) && (m !== "browser" || policy.allow_browser));
  return { order: [...p.order.filter((m) => m === "feed"), ...all, ...p.order.filter((m) => m === "provider")], compare: all.includes("browser"), why: "the last try failed, so every permitted method is used", publicData };
}

/** The product in a permitted feed. Nothing is fetched: the feed is loaded separately, on its own schedule. */
export async function fromFeed(db: Db, p: Page): Promise<Extraction | null> {
  if (!p.id) return null; const f = (await db.query(`select * from private.feed_item($1)`, [p.id])).rows[0]; if (!f) return null;
  const result = resultFromItem(p.url, f.item as FeedItem, { id: f.source_id, name: f.name, feed: true }); result.variantKey = p.variantKey || null;
  return { result, httpStatus: null, retryAfterSeconds: null, insight: note([{ method: "feed", ok: true, reason: null, cents: result.amountCents, confidence: result.confidence.score, ms: 1, agreed: null }], "feed") };
}
const note = (attempts: Attempt[], channel: SourceMethod | null) => ({ structure: null, readiness: null, browserMs: 0, requests: 0, bytes: 0, shot: null, snapshot: null, proposal: null, test: null, attempts, channel });

/** Asks a product data company, within the day's allowance. The store itself isn't visited. */
export async function fromProvider(db: Db, retailerId: string, p: Page, download?: Downloader): Promise<Extraction | null> {
  if (!download) return null;
  const { rows } = await db.query(`select d.* from data_sources d where d.enabled and d.kind = 'provider' and (d.retailer_id = $1 or d.retailer_id is null) and private.has_source($1, 'provider') order by d.retailer_id nulls last, d.price_per_call_cents`, [retailerId]);
  const attempts: Attempt[] = [], gtin = p.identity?.gtins?.[0] ?? "", fill: Record<string, string> = { url: p.url, gtin, sku: p.identity?.sku ?? "", title: p.identity?.name ?? "", slug: slugOf(p.url) };
  for (const s of rows as DataSource[]) {
    const needs = [...s.url.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!); if (needs.some((k) => !fill[k])) continue;
    // Counted before the call, so two checks at once can't go past the allowance.
    if (!(await db.query(`insert into source_items (source_id, key, item) values ($1, $2, '{"calls":1}') on conflict (source_id, key) do update set item = jsonb_build_object('calls', (source_items.item ->> 'calls')::int + 1), seen_at = now() where (source_items.item ->> 'calls')::int < $3 returning 1`, [s.id, `calls:${new Date().toISOString().slice(0, 10)}`, s.daily_limit])).rowCount) continue;
    const t = Date.now(); let reason = "no_price";
    try {
      const r = await download({ url: s.url.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(fill[k]!)), secret: s.secret_name, header: s.secret_header, maxBytes: 2_000_000 });
      if (s.mapping.unit && [401, 403, 429].includes(r.status)) { reason = "access_denied"; await endpointRefused(db, s, r.status); }
      else if (r.status === 404) reason = "not_found"; else if (r.status !== 200) reason = r.status === 429 ? "rate_limited" : "server_error";
      else {
        const endpoint = !!s.mapping.unit, item = endpoint ? readEndpoint(JSON.parse(r.body), s.mapping, { ...emptyIdentity(), ...p.identity, gtins: p.identity?.gtins ?? [] }, s.currency) : answer(JSON.parse(r.body), s, p); await db.query(`update data_sources set last_run_at = now(), last_ok_at = now(), last_error = null where id = $1`, [s.id]);
        if (item) {
          const result = resultFromItem(p.url, item, { id: s.id, name: s.name, feed: false }); result.variantKey = p.variantKey || null;
          // It counts as confirmed only when it names this very page or barcode. Otherwise a person decides.
          if (endpoint || (item.url ? sameUrl(item.url, p) : !!item.gtin && item.gtin === gtin)) result.status = "confirmed";
          attempts.push({ method: "provider", ok: result.status === "confirmed", reason: null, cents: result.amountCents, confidence: result.confidence.score, ms: Date.now() - t, agreed: null, costCents: Number(s.price_per_call_cents) });
          return { result, httpStatus: r.status, retryAfterSeconds: null, insight: note(attempts, "provider") };
        }
      }
    } catch (e) { reason = e instanceof SyntaxError ? "unsupported_content" : "network_error"; }
    if (reason !== "not_found" && reason !== "no_price") await db.query(`update data_sources set last_run_at = now(), last_error = $2 where id = $1`, [s.id, reason]);
    attempts.push({ method: "provider", ok: false, reason, cents: null, confidence: 0, ms: Date.now() - t, agreed: null, costCents: Number(s.price_per_call_cents) });
  }
  return attempts.length ? { result: emptyResult(p.url, "extraction_failed", "no_price", { method: "api", notes: ["no data provider had this product"] }), httpStatus: null, retryAfterSeconds: null, insight: note(attempts, null) } : null;
}
/** The store turned down a request that was approved. It is switched off at once, and a person decides what happens next. */
async function endpointRefused(db: Db, s: DataSource, status: number) {
  await db.query(`update data_sources set enabled = false where id = $1`, [s.id]);
  await db.query(`update capture_endpoints set needs_review = true, decision = 'PERMISSION_REQUIRED' where source_id = $1`, [s.id]);
  await db.query(`select private.tell_admins($1, $2, $3, $4)`, [`endpoint-refused:${s.id}`, "A store refused an approved data request", `${s.name} answered HTTP ${status}, so it is switched off. Check the permission before you approve it again.`, `/admin/assisted/${s.retailer_id}`]);
}
const sameUrl = (a: string, p: Page) => { try { const c = canonicalUrl(a, p.variantKey); return c.url === p.url && c.variantKey === p.variantKey; } catch { return false; } };
/** Finds this product in a provider's answer, which may hold one product or a list. */
function answer(body: unknown, s: DataSource, p: Page): FeedItem | null {
  const list = s.mapping.items || Array.isArray(body) ? parseFeed(JSON.stringify(body), "json", s.mapping, s.currency).items : typeof body === "object" && body ? [readItem(body as Record<string, unknown>, s.mapping, s.currency)].filter((x): x is FeedItem => typeof x === "object") : [];
  return list.find((i) => i.url && sameUrl(i.url, p)) ?? (list.length === 1 ? list[0]! : null);
}

/** Gets one price with the best permitted source, and falls back to the next. A refusal ends the visit; only sources that don't touch the store may follow. */
export async function acquire(db: Db, policy: Policy, p: Page, extract: Extractor, o: { mayVisit: boolean; again?: boolean; download?: Downloader; saved?: ExtractionRequest["saved"] }): Promise<Extraction | null> {
  const feed = await fromFeed(db, p), hasProvider = (await db.query(`select private.has_source($1, 'provider') as ok`, [policy.retailer_id])).rows[0].ok as boolean;
  const plan = await choose(db, policy, { mayVisit: o.mayVisit, hasFeed: !!feed, hasProvider, again: o.again });
  if (feed && plan.order[0] === "feed") return feed;
  const visits = plan.order.filter((m): m is VisitMethod => ["public_data", "page", "browser"].includes(m));
  let x: Extraction | null = null;
  if (visits.length) {
    x = await extract({ url: p.url, variantKey: p.variantKey || null, allowBrowser: policy.allow_browser, saved: o.saved, order: visits, compare: plan.compare, publicData: plan.publicData, currentCents: p.currentCents, patient: o.again });
    if (x.result.amountCents !== null || ["not_found", "variant_required", "variant_not_found"].includes(x.result.reason ?? "")) return x;
  }
  if (!plan.order.includes("provider")) return x;
  const other = await fromProvider(db, policy.retailer_id, p, o.download); if (!other) return x;
  if (x?.insight) other.insight!.attempts = [...(x.insight.attempts ?? []), ...other.insight!.attempts!];
  // The store's own answer explains the failure better than an empty one from a provider.
  return other.result.amountCents !== null || !x ? { ...other, visit: x ?? undefined } : { ...x, insight: { ...x.insight!, attempts: other.insight!.attempts } };
}

/** Adds each method's result to its own record. */
export async function countSources(tx: Db, retailerId: string, x: Extraction): Promise<void> {
  const i = x.insight; if (!i) return;
  if (i.publicData) await tx.query(`insert into retailer_sources (retailer_id, method, detail) values ($1, 'public_data', $2) on conflict (retailer_id, method) do update set detail = excluded.detail where retailer_sources.detail is distinct from excluded.detail`, [retailerId, JSON.stringify(i.publicData)]);
  for (const a of i.attempts ?? []) {
    await tx.query(`insert into retailer_sources as s (retailer_id, method, last_tried_at, last_ok_at, last_reason, agreed_at, disagreed_at) values ($1, $2, now(), case when $3 then now() end, $4, case when $5 then now() end, case when not $5 then now() end)
      on conflict (retailer_id, method) do update set last_tried_at = now(), last_ok_at = coalesce(excluded.last_ok_at, s.last_ok_at), last_reason = excluded.last_reason, agreed_at = coalesce(excluded.agreed_at, s.agreed_at), disagreed_at = coalesce(excluded.disagreed_at, s.disagreed_at)`, [retailerId, a.method, a.ok, a.reason, a.agreed]);
    await tx.query(`insert into source_daily as d (retailer_id, method, day, runs, ok, agreed, disagreed, total_ms, total_confidence, cost_cents) values ($1, $2, (now() at time zone 'Australia/Sydney')::date, 1, $3, $4, $5, $6, $7, $8)
      on conflict (retailer_id, method, day) do update set runs = d.runs + 1, ok = d.ok + excluded.ok, agreed = d.agreed + excluded.agreed, disagreed = d.disagreed + excluded.disagreed, total_ms = d.total_ms + excluded.total_ms, total_confidence = d.total_confidence + excluded.total_confidence, cost_cents = d.cost_cents + excluded.cost_cents`,
      [retailerId, a.method, +a.ok, +(a.agreed === true), +(a.agreed === false), Math.round(a.ms), a.ok ? Math.round(a.confidence) : 0, a.costCents ?? 0]);
  }
}

/** Keeps one line for each problem with a page: what it was, what was done, and how it ended. */
export async function recordFailure(tx: Db, o: { retailerId: string; listingId: string | null; category: FailureCategory | null; reason: string | null; method: SourceMethod | null }): Promise<void> {
  if (!o.category) { if (o.listingId) await tx.query(`update failure_events set outcome = 'recovered', recovered_by = $2, ended_at = now() where listing_id = $1 and outcome = 'open'`, [o.listingId, o.method]); return; }
  const r = RECOVERY[o.category], stopped = isRefusal(o.category);
  if (o.listingId) await tx.query(`update failure_events set outcome = 'replaced', ended_at = now() where listing_id = $1 and outcome = 'open' and category <> $2`, [o.listingId, o.category]);
  await tx.query(`insert into failure_events as f (retailer_id, listing_id, category, reason, method, action, outcome, ended_at) values ($1, $2, $3, $4, $5, $6, $7, case when $7 = 'stopped' then now() end)
    on conflict (listing_id, category) where outcome = 'open' do update set times = f.times + 1, last_at = now(), reason = excluded.reason, method = excluded.method`, [o.retailerId, o.listingId, o.category, o.reason, o.method, r.plan, stopped ? "stopped" : "open"]);
  if (r.notifyAdmins) { const n = (await tx.query(`select name from retailers where id = $1`, [o.retailerId])).rows[0]?.name; await tx.query(`select private.tell_admins($1, $2, $3, $4)`, [`refused:${o.retailerId}`, `${n} doesn't allow automatic checks`, `${r.plan} Customers who track this store see that automatic checks are unavailable.`, `/admin/browser/compatibility/${o.retailerId}`]); }
}

/** Loads a permitted feed, keeps its products, and makes the pages it covers due. Prices then pass the ordinary checks. */
export async function runFeed(db: pg.Pool, job: Job, download?: Downloader): Promise<void> {
  const s = (await db.query(`select * from data_sources where id = $1`, [job.subject_id])).rows[0] as (DataSource & { enabled: boolean }) | undefined;
  const end = (status: "succeeded" | "failed" | "cancelled", error: string | null) => db.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, last_error = $3 where id = $1 and status = 'running'`, [job.id, status, error]);
  if (!s?.enabled || !download) return void (await end("cancelled", "the source is switched off"));
  let error: string | null, kept: number;
  try {
    const r = await download({ url: s.url, secret: s.secret_name, header: s.secret_header, maxBytes: 40_000_000 }); if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const f = parseFeed(r.body, s.format, s.mapping, s.currency), rows = new Map<string, { key: string; url_key: string | null; gtin: string | null; item: FeedItem }>();
    for (const i of f.items) { let u: string | null = null; if (i.url) try { const c = canonicalUrl(i.url); u = c.url + (c.variantKey ? `#${c.variantKey}` : ""); } catch { /* an address we would never open */ } const key = u ?? (i.gtin ? `gtin:${i.gtin}` : null); if (key) rows.set(key, { key, url_key: u, gtin: i.gtin, item: i }); }
    if (!rows.size) throw new Error(f.problems[0] ?? "no usable products");
    const all = [...rows.values()];
    for (let i = 0; i < all.length; i += 2000) await db.query(`insert into source_items (source_id, key, url_key, gtin, item) select $1, x.key, x.url_key, x.gtin, x.item from jsonb_to_recordset($2::jsonb) as x(key text, url_key text, gtin text, item jsonb) on conflict (source_id, key) do update set url_key = excluded.url_key, gtin = excluded.gtin, item = excluded.item, seen_at = now()`, [s.id, JSON.stringify(all.slice(i, i + 2000))]);
    // A product that has left the feed must not keep its old price.
    await db.query(`delete from source_items where source_id = $1 and seen_at < now() - interval '10 minutes'`, [s.id]); kept = rows.size;
    await db.query(`update product_listings l set next_check_at = now() where next_check_at > now() and ($2::uuid is null or l.retailer_id = $2) and exists (select 1 from source_items i where i.source_id = $1 and (i.url_key = l.url or i.url_key = l.url || '#' || l.variant_key) and (i.item ->> 'cents')::int is distinct from l.current_cents)`, [s.id, s.retailer_id]);
    error = f.problems.length ? f.problems.join("; ").slice(0, 300) : null;
  } catch (e) {
    const m = (e as Error).message.slice(0, 300); await db.query(`update data_sources set last_run_at = now(), last_error = $2 where id = $1`, [s.id, m]); return void (await end("failed", m));
  }
  await db.query(`update data_sources set last_run_at = now(), last_ok_at = now(), last_error = $2, items = $3 where id = $1`, [s.id, error, kept]); await end("succeeded", error);
}
