import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import {
  adapterFor, agreed, analyseRequests, canonicalUrl, cleanCapture, judgeTest, pageStructure, parseConfig, proposeConfig, readCapture, snapshot, stillReads, withConfig,
  type CapturedPage, type EndpointField, type ExtractionResult,
} from "@ptp/engine";
import { inTx, nameFrom } from "./jobs";
import { recordReading, type Tx } from "./record";

interface Capture { id: string; user_id: string; listing_id: string; retailer_id: string; url: string; page: unknown; attempts: number }
interface Profile { id: string; revision: number; status: "learning" | "validated" | "approved"; config: unknown }
/** Products a set of reading rules has to agree with before it helps to read other pages. */
const PAGES_NEEDED = 3;

/**
 * Reads one page that a customer sent from their own browser and records its price for that customer. The store is never
 * visited. Returns false when nothing is waiting.
 */
export async function runCapture(db: pg.Pool, now = () => new Date()): Promise<boolean> {
  const c = (await db.query(`select * from private.claim_capture()`)).rows[0] as Capture | undefined; if (!c) return false;
  try { await process(db, c, now()); } catch (e) {
    // Tried again after a minute, three times at most.
    await db.query(`update captures set status = case when attempts >= 3 then 'failed' else 'received' end, reason = 'internal', locked_until = now() + interval '1 minute', finished_at = case when attempts >= 3 then now() end where id = $1 and status = 'processing'`, [c.id]);
    throw new Error(`capture ${c.id}: ${(e as Error).message}`, { cause: e });
  }
  return true;
}

const pageKey = (url: string) => createHash("sha256").update(url).digest("hex").slice(0, 24);

async function process(db: pg.Pool, c: Capture, now: Date) {
  // Cleaned in the browser and by the website before. It is cleaned again here, since this is what everything else builds on.
  const page = cleanCapture(c.page), l = (await db.query(`select variant_key, title, private.plain_variant(variant_key) as variant from product_listings where id = $1`, [c.listing_id])).rows[0] as { title: string | null; variant: string };
  const end = (tx: pg.Pool | Tx, status: string, reason: string | null, result: object = {}) => tx.query(`update captures set status = $2, reason = $3, result = $4, locked_until = null, finished_at = now() where id = $1 and status = 'processing'`, [c.id, status, reason, JSON.stringify(result)]);
  if (!page) return void (await end(db, "failed", "unsupported_content"));
  const profile = (await db.query(`select id, revision, status, config from capture_profiles where retailer_id = $1 and status in ('learning', 'validated', 'approved')`, [c.retailer_id])).rows[0] as Profile | undefined;
  const base = adapterFor(c.url), key = l.variant || null, plain = readCapture(page, { adapter: base, variantKey: key }), saved = profile && parseConfig(profile.config);
  const guided = saved && !saved.problems.length ? readCapture(page, { adapter: withConfig(base, saved.config, profile!.revision, profile!.status === "approved"), variantKey: key }) : null;
  // Saved rules may help to prove a price. They never replace what the page itself proves.
  const helps = guided && profile!.status !== "learning" && guided.status === "confirmed" && (plain.amountCents === null || plain.amountCents === guided.amountCents);
  await inTx(db, async (tx) => {
    const seen = (await tx.query(`select status, agreed_cents from captures where id = $1 for update`, [c.id])).rows[0]; if (seen?.status !== "processing") return; // The customer took it back.
    const cents = seen.agreed_cents as number | null, r = agreed(helps ? guided : plain, cents);
    const rec = await recordReading(tx, { listingId: c.listing_id, jobId: randomUUID(), result: r, now, channel: "assisted", provenance: { capture: c.id }, agreed: cents !== null && cents === r.amountCents });
    const s = rec.assessment.status, reason = r.reason ?? (s === "price_changed_unexpectedly" ? "unusual_change" : null);
    if (s === "confirmed") {
      // The name first came from the address. The page knows better, unless the customer chose their own.
      if (r.product.name) await tx.query(`update monitored_products m set name = left($2, 200) from monitored_listings ml where ml.monitored_product_id = m.id and ml.listing_id = $1 and lower(m.name) in (lower(left($3, 200)), lower($4))`, [c.listing_id, r.product.name, l.title ?? "", nameFrom(c.url)]);
      await tx.query(`update monitored_products m set product_id = x.product_id from product_listings x join monitored_listings ml on ml.listing_id = x.id where x.id = $1 and ml.monitored_product_id = m.id and m.product_id is null and x.product_id is not null`, [c.listing_id]);
      await learnFrom(tx, c, page, r, { profile, guided, plain, cents, now });
    }
    await end(tx, s === "confirmed" || s === "product_unavailable" ? "recorded" : r.amountCents !== null ? "review" : "failed", reason, { status: s, cents: r.amountCents, currency: r.currency, name: r.product.name, stock: r.stock, was: r.originalCents, alerts: rec.alerts, confidence: r.confidence.score });
  });
}

/** Adds to what everyone may know about this store: how its pages are built. No price or value of a page is kept. */
async function learnFrom(tx: Tx, c: Capture, page: CapturedPage, r: ExtractionResult, o: { profile?: Profile; guided: ExtractionResult | null; plain: ExtractionResult; cents: number | null; now: Date }) {
  await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`capture-profile:${c.retailer_id}`]);
  const key = pageKey(canonicalUrl(c.url).url), store = async () => (await tx.query(`select name from retailers where id = $1`, [c.retailer_id])).rows[0].name as string, tell = async (id: string, title: string, body: string) => tx.query(`select private.tell_admins($1, $2, $3, $4)`, [id, title, body, `/admin/assisted/${c.retailer_id}`]);
  let p = (await tx.query(`select id, revision, status, config from capture_profiles where retailer_id = $1 and status in ('learning', 'validated', 'approved') for update`, [c.retailer_id])).rows[0] as Profile | undefined;
  if (p && p.id === o.profile?.id && o.guided) {
    const agrees = judgeTest(o.guided, o.plain, r.amountCents).passed ?? false;
    await tx.query(`insert into capture_profile_results values ($1, $2, $3, $4) on conflict (profile_id, page) do update set agreed = excluded.agreed, at = excluded.at`, [p.id, key, agrees, o.now]);
    const n = (await tx.query(`select count(*) filter (where agreed)::int as yes, count(*) filter (where not agreed)::int as no from capture_profile_results where profile_id = $1 and at > now() - interval '60 days'`, [p.id])).rows[0] as { yes: number; no: number };
    await tx.query(`update capture_profiles set last_used_at = $2, last_ok_at = case when $3 then $2 else last_ok_at end where id = $1`, [p.id, o.now, agrees]);
    if (agrees && p.status === "learning" && n.yes >= PAGES_NEEDED && !n.no) await tx.query(`update capture_profiles set status = 'validated' where id = $1`, [p.id]);
    else if (!agrees && p.status === "learning") { await tx.query(`update capture_profiles set status = 'suspended', review_reason = 'It did not fit another product of this store' where id = $1`, [p.id]); p = undefined; }
    // One odd page is not a change of the store. Two different products are.
    else if (!agrees && n.no >= 2) {
      const first = (await tx.query(`update capture_profiles set needs_review = true, review_reason = 'The saved rules no longer match the page on more than one product' where id = $1 and not needs_review returning 1`, [p.id])).rowCount;
      if (first) await tell(`capture-profile:${p.id}`, `Reading rules for ${await store()} need a look`, "Pages that customers captured no longer match the saved rules. The store may have changed its pages.");
    }
  }
  const shot = snapshot(page);
  if (!p) {
    const proposal = proposeConfig(shot, r, { staticEnough: false, knownCents: r.amountCents });
    if (proposal.config.selectors.some((s) => s.kind === "current") || proposal.config.dataPaths.length) {
      const id = (await tx.query(`insert into capture_profiles (retailer_id, revision, config, basis, structure, last_used_at, last_ok_at) select $1, coalesce(max(revision), 0) + 1, $2, $3, $4, $5, $5 from capture_profiles where retailer_id = $1 returning id`, [c.retailer_id, JSON.stringify({ ...proposal.config, productPaths: [] }), proposal.basis, pageStructure(shot).fingerprint, o.now])).rows[0].id;
      await tx.query(`insert into capture_profile_results values ($1, $2, true, $3)`, [id, key, o.now]);
    }
  }
  // A request that is known, but no longer has its price in the same place, is looked at by a person.
  for (const e of (await tx.query(`select id, host, path, fields, needs_review from capture_endpoints where retailer_id = $1 and fields @> '[{"field":"price"}]'`, [c.retailer_id])).rows as { id: string; host: string; path: string; fields: EndpointField[]; needs_review: boolean }[]) {
    if (stillReads(page, e, r) !== false || e.needs_review) continue;
    await tx.query(`update capture_endpoints set needs_review = true, earlier_schema = response_schema where id = $1`, [e.id]);
    await tell(`capture-endpoint:${e.id}`, `A data request of ${await store()} has changed`, `The answer of ${e.host}${e.path} no longer has the price where it used to be.`);
  }
  for (const e of analyseRequests(page, r)) {
    const id = (await tx.query(`insert into capture_endpoints as t (retailer_id, host, path, keys, template, own, response_schema, schema_hash, fields, signed_in, session_keys, times_seen, first_at, last_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$12)
      on conflict (retailer_id, host, path) do update set keys = excluded.keys, template = coalesce(t.template, excluded.template), response_schema = excluded.response_schema, schema_hash = excluded.schema_hash, fields = case when excluded.fields @> '[{"field":"price"}]' or not t.fields @> '[{"field":"price"}]' then excluded.fields else t.fields end,
        signed_in = t.signed_in or excluded.signed_in, session_keys = t.session_keys or excluded.session_keys, times_seen = t.times_seen + 1, last_at = excluded.last_at returning id`,
      [c.retailer_id, e.host.slice(0, 200), e.path, e.keys, e.template, e.own, JSON.stringify(e.schema), e.schemaHash, JSON.stringify(e.fields), e.signedIn, e.sessionKeys, o.now])).rows[0].id;
    await tx.query(`insert into capture_endpoint_pages values ($1, $2) on conflict do nothing`, [id, key]);
  }
}
