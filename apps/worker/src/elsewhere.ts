import type pg from "pg";
import { canonicalUrl, isRetryable, isSameModel, modelInAddress, modelsOf, productLists, readSitemap, searchableModel, showsModel, sitemapsOf, targetFrom, type SearchTarget } from "@ptp/engine";
import { knowledgeOf } from "./intelligence";
import { finish, inTx, listingFor, policyFor, retryOrBury, type Extractor, type Job } from "./jobs";
import { recordReading } from "./record";
import { acquire, type Downloader } from "./sources";

type Db = pg.Pool | pg.PoolClient;
const LISTS = 8, PAGES = 60_000, WEEK = "7 days";
/** False until the migration is installed, so a new tracker runs on an older database. */
const installed = async (db: Db) => (await db.query(`select to_regprocedure('private.follow_elsewhere()') is not null as ok`)).rows[0].ok as boolean;
const COLUMNS = `l.id, l.url, l.title, l.identity, l.retailer_id, r.name as retailer, p.brand, p.model, p.colour, p.size, (select m.name from monitored_listings ml join monitored_products m on m.id = ml.monitored_product_id where ml.listing_id = l.id order by m.created_at limit 1) as watched_name`;
interface Row { id: string; url: string; title: string | null; identity: { name?: string; brand?: string; model?: string; mpn?: string; colour?: string; size?: string } | null; retailer_id: string; retailer: string; brand: string | null; model: string | null; colour: string | null; size: string | null; watched_name: string | null }
/** The exact product a page stands for, even when we never opened it. */
function targetOf(l: Row): SearchTarget { const id = l.identity ?? {}, name = l.title ?? id.name ?? l.watched_name; return targetFrom({ url: l.url, retailer: l.retailer, name, brand: id.brand ?? l.brand, model: id.model ?? l.model ?? id.mpn ?? modelsOf({ ...id, name } as Parameters<typeof modelsOf>[0])[0], colour: id.colour ?? l.colour, size: id.size ?? l.size }); }

/** The model that will be looked for at other stores, null when the page shows none, or undefined when this is switched off. */
export async function looksElsewhere(db: pg.Pool, listing: string): Promise<string | null | undefined> {
  if (!(await installed(db)) || !(await db.query(`select private.elsewhere_on() as ok`)).rows[0].ok) return undefined;
  const l = (await db.query(`select ${COLUMNS} from product_listings l join retailers r on r.id = l.retailer_id left join products p on p.id = l.product_id where l.id = $1`, [listing])).rows[0] as Row; return searchableModel(targetOf(l).model);
}

/**
 * For each followed page that can't be read: follows the same model where it is already known, and otherwise looks it up in
 * the page lists of stores that allow our checks. A page found that way is opened once, as an ordinary visit, to be sure.
 */
export async function lookElsewhere(c: Db): Promise<{ followed: number; lists: number; pages: number } | null> {
  if (!(await installed(c)) || !(await c.query(`select private.elsewhere_on() as ok`)).rows[0].ok) return null;
  const followed = (await c.query(`select private.follow_elsewhere() as n`)).rows[0].n as number; let lists = 0, pages = 0;
  const due = (await c.query(`select ${COLUMNS} from private.closed_pages() l join retailers r on r.id = l.retailer_id left join products p on p.id = l.product_id
    where l.elsewhere is null or (l.elsewhere ->> 'at')::timestamptz < greatest(now() - interval '${WEEK}', (select max(read_at) from store_catalogues)) order by l.elsewhere ->> 'at' nulls first limit 20`)).rows as Row[];
  for (const l of due) {
    const t = targetOf(l), model = searchableModel(t.model);
    if (model) {
      // Only words that contain the model are read here. Whether it is exactly this model is decided below.
      const found = (await c.query(`select s.url, s.retailer_id from store_pages s where s.retailer_id <> $1 and strpos(translate(lower(s.url), '-_.', ''), lower($2)) > 0 and private.may_visit(s.retailer_id) and private.on_store(s.retailer_id, s.url)
        and not exists (select 1 from same_model_pages x where x.listing_id = $3 and x.retailer_id = s.retailer_id and x.result = 'same') and not exists (select 1 from same_model_pages x where x.listing_id = $3 and x.url = s.url and x.checked_at > now() - interval '${WEEK}') limit 200`, [l.retailer_id, model, l.id])).rows as { url: string; retailer_id: string }[], per = new Map<string, number>();
      for (const f of found.filter((x) => modelInAddress(x.url, model)).sort((a, b) => a.url.length - b.url.length)) {
        const n = per.get(f.retailer_id) ?? 0; if (n >= 2) continue; per.set(f.retailer_id, n + 1); pages++;
        await c.query(`insert into same_model_pages (listing_id, url, retailer_id, result) values ($1, $2, $3, 'queued') on conflict (listing_id, url) do update set result = 'queued', checked_at = now()`, [l.id, f.url, f.retailer_id]);
        await c.query(`insert into monitoring_jobs (kind, subject_id, retailer_id, priority, max_attempts, payload) values ('same_model', $1, $2, 30, 3, $3)`, [l.id, f.retailer_id, JSON.stringify({ url: f.url })]);
      }
    }
    await c.query(`update product_listings set elsewhere = jsonb_build_object('at', now(), 'model', $2::text) where id = $1`, [l.id, model]);
  }
  // What customers read. Someone who removed a store isn't told that it is still being looked for.
  await c.query(`with s as materialized (select l.id, l.elsewhere, case when l.elsewhere ->> 'model' is null then 'NO_MODEL'
      when exists (select 1 from product_listings o where o.product_id = l.product_id and o.id <> l.id and o.owner_id is null and o.retailer_id <> l.retailer_id and o.last_status = 'confirmed' and private.may_visit(o.retailer_id)) or exists (select 1 from same_model_pages x where x.listing_id = l.id and x.result = 'same') then 'FOUND'
      when exists (select 1 from same_model_pages x where x.listing_id = l.id and x.result = 'queued' and x.checked_at > now() - interval '1 day') or not exists (select 1 from store_catalogues where read_at is not null) or exists (select 1 from monitoring_jobs j where j.kind = 'catalogue' and j.status in ('queued', 'running')) then 'LOOKING' else 'NOT_FOUND' end as state
    from private.closed_pages() l where l.elsewhere is not null) update product_listings l set elsewhere = l.elsewhere || jsonb_build_object('state', s.state) from s where l.id = s.id and l.elsewhere ->> 'state' is distinct from s.state`);
  // The lists are read once a week, and only while somebody needs them, at stores where our checks have worked.
  if ((await c.query(`select exists (select 1 from private.closed_pages() where elsewhere ->> 'model' is not null) as ok`)).rows[0].ok) lists = (await c.query(`insert into monitoring_jobs (kind, retailer_id, priority, max_attempts)
    select 'catalogue', r.id, 50, 1 from retailers r join retailer_adapters ra on ra.retailer_id = r.id left join store_catalogues s on s.retailer_id = r.id
    where private.may_visit(r.id) and r.homepage is not null and coalesce(s.next_at, '-infinity') <= now() and (ra.adapter_id <> 'generic' or exists (select 1 from product_listings l where l.retailer_id = r.id and l.owner_id is null and l.last_confirmed_at is not null))
      and not exists (select 1 from monitoring_jobs j where j.kind = 'catalogue' and j.retailer_id = r.id and j.status in ('queued', 'running')) order by s.next_at nulls first, ra.adapter_id = 'generic' limit 20`)).rowCount ?? 0;
  return followed || lists || pages ? { followed, lists, pages } : null;
}

/** One round of the above. The schedule queues it while somebody follows a page that can't be read. */
export async function runElsewhere(db: pg.Pool, job: Job): Promise<void> { await lookElsewhere(db); await db.query(`update monitoring_jobs set status = 'succeeded', finished_at = now(), locked_until = null where id = $1 and status = 'running'`, [job.id]); }

/** Reads a store's published list of product pages. A refusal is an answer: it is tried again in a month. */
export async function runCatalogue(db: pg.Pool, job: Job, download?: Downloader): Promise<void> {
  const s = (await db.query(`select r.homepage, private.may_visit(r.id) as ok, ap.min_delay_seconds as gap from retailers r join retailer_access_policies ap on ap.retailer_id = r.id where r.id = $1`, [job.retailer_id])).rows[0];
  const end = (status: string, error: string | null) => db.query(`update monitoring_jobs set status = $2, finished_at = now(), locked_until = null, last_error = $3 where id = $1 and status = 'running'`, [job.id, status, error]);
  if (!s?.ok || !download) return void (await end("cancelled", "the store may not be visited"));
  let asked = 0; const pages = new Set<string>();
  const get = async (url: string) => {
    // The store's own spacing holds between files, and the job stays ours meanwhile.
    if (asked++) await new Promise((r) => setTimeout(r, Math.min(s.gap, 60) * 1000));
    await db.query(`update monitoring_jobs set locked_until = now() + interval '5 minutes' where id = $1 and status = 'running'`, [job.id]); await db.query(`update retailer_access_policies set last_request_at = now() where retailer_id = $1`, [job.retailer_id]);
    const r = await download({ url, secret: null, header: "authorization", maxBytes: 40_000_000, store: true }); if (r.status !== 200) throw new Error(`HTTP ${r.status}`); return r.body;
  };
  try {
    const origin = new URL(s.homepage).origin, named = sitemapsOf(await get(`${origin}/robots.txt`).catch((e: Error) => { if (e.message === "HTTP 404") return ""; throw e; })), mine = async (u: string) => (await db.query(`select private.on_store($1, $2) as ok`, [job.retailer_id, u])).rows[0].ok as boolean;
    const todo: string[] = productLists(named.length ? named : [`${origin}/sitemap.xml`]); if (!todo.length) todo.push(...named); let read = 0;
    for (let u = todo.shift(); u && read < LISTS + 2 && pages.size < PAGES; u = todo.shift()) { if (!(await mine(u))) continue; read++; const x = readSitemap(await get(u)); if (x.index) todo.unshift(...productLists(x.urls)); else for (const p of x.urls) if (showsModel(p) && pages.size < PAGES) pages.add(p); }
    if (!pages.size) throw new Error("no product pages listed");
    const all = [...pages];
    await inTx(db, async (tx) => {
      await tx.query(`delete from store_pages where retailer_id = $1`, [job.retailer_id]);
      for (let i = 0; i < all.length; i += 5000) await tx.query(`insert into store_pages (retailer_id, url) select $1, unnest($2::text[])`, [job.retailer_id, all.slice(i, i + 5000)]);
      await tx.query(`insert into store_catalogues (retailer_id, read_at, next_at, pages) values ($1, now(), now() + interval '${WEEK}', $2) on conflict (retailer_id) do update set read_at = now(), next_at = excluded.next_at, pages = excluded.pages, error = null`, [job.retailer_id, all.length]);
    });
    await end("succeeded", null);
  } catch (e) {
    const m = (e as Error).message.slice(0, 200), refused = /HTTP (401|403|429)|page_not_allowed|no product pages/.test(m);
    await db.query(`insert into store_catalogues (retailer_id, next_at, error) values ($1, now() + $2::interval, $3) on conflict (retailer_id) do update set next_at = excluded.next_at, error = excluded.error`, [job.retailer_id, refused ? "30 days" : "1 day", m]); await end("failed", m);
  }
}

/** Opens one page of another store, in the ordinary way, and keeps it only when it is the same exact model. */
export async function runSameModel(db: pg.Pool, job: Job, extract: Extractor, now: () => Date, download?: Downloader): Promise<void> {
  const l = (await db.query(`select ${COLUMNS} from product_listings l join retailers r on r.id = l.retailer_id left join products p on p.id = l.product_id where l.id = $1`, [job.subject_id])).rows[0] as Row | undefined, policy = await policyFor(db, "r.id = $1", job.retailer_id!), url = String(job.payload.url ?? "");
  const ok = l && policy && (await db.query(`select private.may_visit($1) and private.on_store($1, $2) and private.elsewhere_on() as ok`, [job.retailer_id, url])).rows[0].ok;
  if (!ok) return void (await db.query(`update monitoring_jobs set status = 'cancelled', finished_at = now(), locked_until = null, last_error = 'no longer wanted, or the store may not be visited' where id = $1`, [job.id]));
  const say = (q: Db, result: string, other: string | null = null) => q.query(`insert into same_model_pages (listing_id, url, retailer_id, result, other_id) values ($1, $2, $3, $4, $5) on conflict (listing_id, url) do update set result = excluded.result, other_id = excluded.other_id, checked_at = now()`, [l.id, url, job.retailer_id, result, other]);
  const c = canonicalUrl(url), t = targetOf(l), known = (await db.query(`select id, identity, title, last_status, current_cents, last_confirmed_at from product_listings where url = $1 and variant_key = $2 and owner_id is null`, [c.url, c.variantKey])).rows[0];
  // Read in the last day already, so nothing is opened.
  if (known?.last_status === "confirmed" && now().getTime() - known.last_confirmed_at.getTime() < 86_400_000) {
    await say(db, isSameModel(t, { url, product: { ...known.identity, name: known.title ?? known.identity?.name ?? null } }) ? "same" : "different", known.id); await db.query(`select private.follow_elsewhere()`);
    return void (await db.query(`update monitoring_jobs set status = 'succeeded', finished_at = now(), locked_until = null where id = $1`, [job.id]));
  }
  const x = (await acquire(db, policy, { id: known?.id ?? null, url: c.url, variantKey: c.variantKey, currentCents: known?.current_cents ?? null, identity: known?.identity }, extract, { mayVisit: true, again: job.attempts > 1, download, saved: (await knowledgeOf(db, policy.retailer_id)).saved }))!, r = x.result;
  if (isRetryable(r.reason) && r.amountCents === null && (await retryOrBury(db, job, r.reason!, false))) return;
  const same = isSameModel(t, { url, product: r.product });
  await inTx(db, async (tx) => {
    if (r.amountCents === null || !same) { await say(tx, r.amountCents === null ? "no_price" : "different"); await finish(tx, job, x, policy.retailer_id, r.status); return; }
    const id = await listingFor(tx, policy.retailer_id, c, r.variants.find((o) => o.key === r.variantKey)?.label ?? null, r.product.name), rec = await recordReading(tx, { listingId: id, jobId: job.id, result: r, now: now(), retryAfterSeconds: x.retryAfterSeconds, channel: x.insight?.channel ?? null });
    await finish(tx, job, x, policy.retailer_id, rec.assessment.status, rec.assessment.checks, id); await say(tx, rec.assessment.status === "confirmed" ? "same" : "no_price", id); await tx.query(`select private.follow_elsewhere()`);
  });
}
