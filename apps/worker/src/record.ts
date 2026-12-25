import type pg from "pg";
import {
  assessObservation, evaluateRule, planNextCheck, DEFAULT_PROFILES, normaliseBrand, matchProducts, modelsOf, emptyIdentity,
  type Assessment, type Baseline, type Currency, type ExtractionResult, type ListingView, type ProductIdentity, type Profiles, type Rule, type SourceMethod, type StockStatus,
} from "@ptp/engine";

export type Tx = pg.PoolClient;
export interface ListingRow {
  id: string; retailer_id: string; product_id: string | null; url: string; variant_key: string; identity: ProductIdentity; current_cents: number | null; currency: Currency | null;
  previous_cents: number | null; price_changed_at: Date | null; restocked_at: Date | null; stock: StockStatus; low_cents: number | null; last_confirmed_at: Date | null; held_cents: number | null; held_count: number; consecutive_failures: number;
}
export interface Recorded { observationId: string | null; assessment: Assessment; alerts: number; duplicate: boolean }

const identityOf = (p: Partial<ProductIdentity> | null | undefined): ProductIdentity => ({ ...emptyIdentity(), ...p });

/** Finds or creates the shared product for a listing. A doubtful match is left for a person. */
export async function linkProduct(tx: Tx, listingId: string, id: ProductIdentity): Promise<string | null> {
  if (!id.name) return null;
  const brand = normaliseBrand(id.brand), models = modelsOf(id);
  const keys = [...id.gtins.map((g) => ["gtin", g]), ...(brand ? models.map((m) => ["brand_model", `${brand}:${m}`]) : [])] as [string, string][];
  for (const k of keys.map((k) => k.join(":")).sort()) await tx.query(`select pg_advisory_xact_lock(hashtext($1))`, [`product:${k}`]);
  const { rows } = await tx.query(
    `select p.*, coalesce((select array_agg(value) from product_identifiers i where i.product_id = p.id and type = 'gtin'), '{}') as gtins, bool_or(c.exact) as exact from (
       select product_id as id, true as exact from product_identifiers where (type, value) in (select * from unnest($1::text[], $2::text[]))
       union all (select id, false from products where name operator(extensions.%) $3 order by extensions.similarity(name, $3) desc limit 5)
     ) c join products p on p.id = c.id group by p.id limit 20`,
    [keys.map((k) => k[0]), keys.map((k) => k[1]), id.name]);
  const scored = rows.map((p) => ({ id: p.id as string, m: matchProducts(identityOf({ name: p.name, brand: p.brand, model: p.model, colour: p.colour, size: p.size, gtins: p.gtins }), id) }));
  const same = scored.filter((s) => s.m.decision === "same").sort((a, b) => b.m.confidence - a.m.confidence)[0];
  let productId = same?.id;
  if (!productId) {
    const confidence = id.gtins.length ? 95 : brand && models.length ? 90 : 40;
    productId = (await tx.query(`insert into products (name, brand, brand_key, model, category, colour, size, image_url, identity_confidence) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
      [id.name.slice(0, 300), id.brand, brand, id.model ?? id.mpn, id.category, id.colour, id.size, /^https:\/\//.test(id.imageUrl ?? "") ? id.imageUrl : null, confidence])).rows[0].id as string;
    const maybe = scored.filter((s) => s.m.decision === "review").sort((a, b) => b.m.confidence - a.m.confidence)[0];
    if (maybe) await tx.query(`insert into product_match_reviews (listing_id, suggested_product_id, origin, note) values ($1,$2,'system',$3)`, [listingId, maybe.id, `${maybe.m.confidence}%: ${maybe.m.reasons.join(", ")}`]);
  }
  for (const [t, v] of keys) await tx.query(`insert into product_identifiers values ($1,$2,$3) on conflict do nothing`, [t, v, productId]);
  await tx.query(`update product_listings set product_id = $2, match_status = 'matched', match_confidence = $3, match_basis = $4 where id = $1 and match_status <> 'confirmed'`, [listingId, productId, same?.m.confidence ?? 100, same?.m.basis ?? "first_listing"]);
  return productId;
}

/** Writes one reading, updates the listing and raises alerts, all in the caller's transaction. */
export async function recordReading(tx: Tx, o: { listingId: string; jobId: string; result: ExtractionResult; now: Date; retryAfterSeconds?: number | null; by?: string | null; channel?: SourceMethod | null; provenance?: Record<string, unknown> | null }): Promise<Recorded> {
  const { result: r, now } = o;
  const l = (await tx.query(`select * from product_listings where id = $1 for update`, [o.listingId])).rows[0] as ListingRow;
  const recent = (await tx.query(`select amount_cents from price_observations where listing_id = $1 and status = 'confirmed' and observed_at > $2::timestamptz - interval '120 days' order by observed_at desc limit 20`, [l.id, now])).rows.map((x) => x.amount_cents as number);
  const base: Baseline | null = l.current_cents !== null && l.currency ? { amountCents: l.current_cents, currency: l.currency, observedAt: l.last_confirmed_at ?? now, recentCents: recent, product: l.identity?.name ? identityOf(l.identity) : null } : null;
  // A price a person saw counts as the second look that a large change needs. A slipped decimal point is still held.
  const a = assessObservation(r, base, r.method === "human" ? 1 : r.amountCents !== null && l.held_cents === r.amountCents ? l.held_count : 0);

  let productId = l.product_id;
  if (!productId && ["confirmed", "probable"].includes(a.status)) productId = await linkProduct(tx, l.id, r.product);

  const unchanged = await sameAsLast(tx, l, a, r, now); // A page is read 288 times a day. A price that stays the same is written every six hours.
  const ins = unchanged ? { rows: [{ id: unchanged }] } : await tx.query(
    `insert into price_observations (listing_id, retailer_id, product_id, job_id, observed_at, status, amount_cents, currency, original_cents, discount_pct, member_cents, delivery_cents, stock, confidence, method, adapter_id, adapter_version, variant_key, source_url, reason, signals, reviewed_by, reviewed_at, channel, provenance, price_type)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::uuid,case when $22::uuid is not null then $5::timestamptz end,$23,$24,$25) on conflict (job_id) do nothing returning id`,
    [l.id, l.retailer_id, productId, o.jobId, now, a.status, r.amountCents, r.currency, r.originalCents, r.discountPct, r.memberCents, r.deliveryCents, r.stock, r.confidence.score, r.method, r.adapterId, r.adapterVersion, l.variant_key, l.url, r.reason,
      JSON.stringify({ ...r.confidence, notes: r.notes }), o.by ?? null, o.channel ?? null, o.provenance ? JSON.stringify(o.provenance) : null, r.amountCents === null ? null : r.originalCents !== null && r.originalCents > r.amountCents ? "promotional" : "regular"]);
  const observationId = ins.rows[0]?.id as string | undefined;
  if (!observationId) return { observationId: null, assessment: a, alerts: 0, duplicate: true };
  if (!unchanged) for (const c of a.checks) await tx.query(`insert into price_validation_results values ($1,$2,$3,$4)`, [observationId, c.name, c.passed, c.detail]);

  const confirmed = a.status === "confirmed";
  const failed = r.amountCents === null && a.status !== "product_unavailable";
  const held = a.status === "price_changed_unexpectedly";
  const priceChanged = confirmed && l.current_cents !== null && r.amountCents !== l.current_cents;
  // Stock is taken only from a page that was actually read.
  const stock: StockStatus = r.stock !== "unknown" && !failed && !held ? r.stock : a.status === "product_unavailable" ? "out_of_stock" : l.stock;
  const failures = failed ? l.consecutive_failures + 1 : 0;
  const restocked = stock === "in_stock" && ["out_of_stock", "backorder"].includes(l.stock) ? now : l.restocked_at;
  const changedAt = priceChanged ? now : l.price_changed_at, from = priceChanged ? l.current_cents : l.previous_cents, price = confirmed ? r.amountCents : l.current_cents;
  const plan = planNextCheck({
    status: a.status, reason: r.reason, consecutiveFailures: failures, retryAfterSeconds: o.retryAfterSeconds, needsRecheck: a.needsRecheck && l.held_count < 5,
    lastChangePct: from && price ? ((price - from) / from) * 100 : null, hoursSinceChange: hours(now, changedAt), hoursSinceRestock: hours(now, restocked), ...(await demand(tx, l, price, now)),
  });

  await tx.query(
    `update product_listings set last_checked_at = $2, last_status = $3, last_reason = $4, consecutive_failures = $5, next_check_at = $2::timestamptz + make_interval(mins => $6), previous_stock = stock, stock = $7,
       held_cents = $8, held_count = $9, title = coalesce($10, title), check_profile = $11, check_reason = $12, restocked_at = $13 where id = $1`,
    [l.id, now, a.status, r.reason, failures, plan.minutes, stock, held ? r.amountCents : null, held ? (l.held_cents === r.amountCents ? l.held_count + 1 : 1) : 0, confirmed ? r.product.name?.slice(0, 300) : null, plan.profile, plan.why, restocked]);
  if (confirmed) {
    await tx.query(
      `update product_listings set previous_cents = case when current_cents is distinct from $2 then current_cents else previous_cents end, price_changed_at = case when current_cents is distinct from $2 then $3 else price_changed_at end,
         current_cents = $2, currency = $4, original_cents = $5, discount_pct = $6, last_confirmed_at = $3, first_confirmed_at = coalesce(first_confirmed_at, $3), low_at = case when low_cents is null or $2 < low_cents then $3 else low_at end,
         low_cents = least(coalesce(low_cents, $2), $2), high_cents = greatest(coalesce(high_cents, $2), $2), identity = case when identity = '{}' then $7::jsonb else identity end where id = $1`,
      [l.id, r.amountCents, now, r.currency, r.originalCents, r.discountPct, JSON.stringify(r.product)]);
    await tx.query(`update monitored_listings set start_cents = $2 where listing_id = $1 and start_cents is null`, [l.id, r.amountCents]);
    await tx.query(
      `insert into price_history_aggregates as h values ($1, ($2::timestamptz at time zone 'Australia/Sydney')::date, $3, $3, $3, 1, $4)
       on conflict (listing_id, day) do update set min_cents = least(h.min_cents, excluded.min_cents), max_cents = greatest(h.max_cents, excluded.max_cents), close_cents = excluded.close_cents, observations = h.observations + 1`, [l.id, now, r.amountCents, r.currency]);
  }
  const readable = confirmed || (a.status === "product_unavailable" && l.current_cents !== null);
  const alerts = readable ? await raiseAlerts(tx, l, { observationId, now, priceChanged, stockChanged: stock !== l.stock }) : 0;
  return { observationId, assessment: a, alerts, duplicate: false };
}

/** The stored reading that says the same as this one, if it is recent. */
async function sameAsLast(tx: Tx, l: ListingRow, a: Assessment, r: ExtractionResult, now: Date): Promise<string | null> {
  if (a.status !== "confirmed" || r.method === "human") return null;
  const o = (await tx.query(`select id, status, amount_cents, currency, original_cents, member_cents, stock, observed_at from price_observations where listing_id = $1 and channel is distinct from 'search' order by observed_at desc limit 1`, [l.id])).rows[0];
  return o && o.status === "confirmed" && o.amount_cents === r.amountCents && o.currency === r.currency && o.original_cents === r.originalCents && o.member_cents === r.memberCents && o.stock === r.stock && now.getTime() - o.observed_at.getTime() < 6 * 3_600_000 ? o.id : null;
}

const hours = (now: Date, at: Date | null) => (at ? (now.getTime() - at.getTime()) / 3_600_000 : null);
/** Who is waiting for this page, how lively its price is, and how busy the service is. One page has one schedule, however many people watch it. */
async function demand(tx: Tx, l: ListingRow, price: number | null, now: Date) {
  const w = (await tx.query(
    `select coalesce(min(m.interval_minutes), 1440) as requested, count(m.id)::int as watchers, min(sp.min_interval_minutes) as plan, (select min_interval_minutes from retailer_access_policies where retailer_id = $2) as policy,
       (select count(*)::int from (select close_cents, lag(close_cents) over (order by day) as prev from price_history_aggregates where listing_id = $1 and day > current_date - 30) d where prev is not null and prev <> close_cents) as changes,
       (select coalesce(100 * stddev_pop(close_cents) / nullif(avg(close_cents), 0), 0)::float from price_history_aggregates where listing_id = $1 and day > current_date - 90) as spread,
       (select min(100.0 * ($3::int - r.threshold_cents) / $3::int)::float from monitored_listings x join monitoring_rules r on r.monitored_product_id = x.monitored_product_id where x.listing_id = $1 and r.type = 'price_below' and r.status = 'active' and r.threshold_cents < $3::int) as near,
       exists (select 1 from retailer_promotions p where (p.retailer_id is null or p.retailer_id = $2) and $4::timestamptz between p.starts_at and p.ends_at) as promotion,
       greatest(private.browser_ms_today()::float / 60000 / greatest((private.setting('daily_browser_minutes', '600'))::text::float, 1), (select count(*) from monitoring_jobs where status = 'queued' and run_at <= now())::float / greatest((private.setting('max_concurrent_jobs', '10'))::text::float * 30, 1)) as load,
       (select jsonb_object_agg(code, minutes) from monitoring_profiles) as profiles
     from monitored_listings ml join monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' left join lateral private.entitlement(m.user_id) e on true left join subscription_plans sp on sp.id = e.plan_id where ml.listing_id = $1`, [l.id, l.retailer_id, price, now])).rows[0];
  return { requestedMinutes: Number(w.requested), policyMinutes: w.policy as number, planMinutes: w.plan === null ? undefined : Number(w.plan), changes30d: w.changes as number, watchers: w.watchers as number, volatilityPct: w.spread as number, nearestTargetPct: w.near as number | null,
    promotion: w.promotion as boolean, load: w.load as number, profiles: { ...DEFAULT_PROFILES, ...w.profiles } as Profiles };
}

/** `searched` is a price from a search service. It stands in for this page's price only here, and every message says where it came from. */
export async function raiseAlerts(tx: Tx, before: ListingRow, c: { observationId: string; now: Date; priceChanged: boolean; stockChanged: boolean; searched?: { cents: number; previous: number | null } }): Promise<number> {
  const { rows: rules } = await tx.query(
    `select r.*, m.user_id, m.name as item, p.phone_verified_at, p.timezone, np.email_alerts, np.sms_alerts, np.quiet_start, np.quiet_end, sp.sms_per_month from monitored_listings ml
       join monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' join monitoring_rules r on r.monitored_product_id = m.id and r.status <> 'paused' join profiles p on p.id = m.user_id
       join notification_preferences np on np.user_id = m.user_id cross join lateral private.entitlement(m.user_id) e join subscription_plans sp on sp.id = e.plan_id where ml.listing_id = $1 order by r.id for update of r`, [before.id]);
  let sent = 0;
  const viewsFor = new Map<string, (ListingView & { retailer: string; currency: string })[]>();
  for (const x of rules) {
    let views = viewsFor.get(x.monitored_product_id);
    if (!views) {
      const { rows } = await tx.query(`select l.id, l.current_cents, l.previous_cents, l.low_cents, l.discount_pct, l.stock, l.currency, ml.start_cents, r.name as retailer from monitored_listings ml join product_listings l on l.id = ml.listing_id join retailers r on r.id = l.retailer_id where ml.monitored_product_id = $1`, [x.monitored_product_id]);
      views = rows.map((l) => {
        const changed = l.id === before.id;
        if (changed && c.searched) return { listingId: l.id, currentCents: c.searched.cents, previousCents: c.searched.previous, startCents: l.start_cents, priorLowCents: null, discountPct: null, stock: l.stock, previousStock: l.stock, retailer: l.retailer, currency: "AUD" };
        return { listingId: l.id, currentCents: l.currency === "AUD" ? l.current_cents : null, previousCents: changed && c.priceChanged ? before.current_cents : null, startCents: l.start_cents,
          priorLowCents: changed && c.priceChanged ? before.low_cents : null, discountPct: l.discount_pct === null ? null : Number(l.discount_pct), stock: l.stock, previousStock: changed ? before.stock : l.stock, retailer: l.retailer, currency: l.currency };
      });
      viewsFor.set(x.monitored_product_id, views);
    }
    const rule: Rule = { id: x.id, type: x.type, scope: x.scope, listingId: x.listing_id, thresholdCents: x.threshold_cents, thresholdPct: x.threshold_pct === null ? null : Number(x.threshold_pct), baseline: x.baseline, cooldownHours: x.cooldown_hours, status: x.status, suspendedUntil: x.suspended_until };
    const out = evaluateRule(rule, { armed: x.armed, lastTriggeredAt: x.last_triggered_at, lastTriggeredCents: x.last_triggered_cents }, before.id, views, c.now);
    if (out.state.armed !== x.armed || out.fire) await tx.query(`update monitoring_rules set armed = $2, last_triggered_at = $3, last_triggered_cents = $4 where id = $1`, [x.id, out.state.armed, out.state.lastTriggeredAt, out.state.lastTriggeredCents]);
    if (!out.fire) continue;
    const searched = !!c.searched && out.listingId === before.id;
    const v = views.find((y) => y.listingId === out.listingId)!;
    const previous = out.previousCents ?? (v.listingId === before.id && before.current_cents !== v.currentCents ? before.current_cents : null) ?? v.startCents;
    const alert = (await tx.query(`insert into alerts (user_id, rule_id, monitored_product_id, listing_id, observation_id, rule_type, price_cents, previous_cents, threshold_cents, threshold_pct, currency) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'AUD') on conflict do nothing returning id`,
      [x.user_id, x.id, x.monitored_product_id, v.listingId, c.observationId, x.type, v.currentCents, previous, x.threshold_cents, x.threshold_pct])).rows[0]?.id;
    if (!alert) continue;
    sent++;
    const data = { item: x.item, retailer: v.retailer, type: x.type, price_cents: v.currentCents, previous_cents: previous, threshold_cents: x.threshold_cents, threshold_pct: x.threshold_pct, observed_at: c.now.toISOString(), monitored_product_id: x.monitored_product_id, searched };
    const wantsSms = x.channels.includes("sms") && x.sms_alerts && x.phone_verified_at;
    const channels = ["in_app", ...(x.channels.includes("email") && x.email_alerts ? ["email"] : []), ...(wantsSms ? ["sms"] : [])];
    const { title, body } = describeAlert(data);
    const ev = (await tx.query(`select private.notify($1,'price_alert',$2,$3,$4,$5,'price_alert',$6,$7) as id`, [x.user_id, title, body, `/products/${x.monitored_product_id}`, `alert:${alert}`, JSON.stringify(data), channels])).rows[0].id;
    await tx.query(`update notification_events set alert_id = $2 where id = $1`, [ev, alert]);
    if (wantsSms) {
      const used = (await tx.query(`select count(*)::int as n from notification_deliveries where user_id = $1 and channel = 'sms' and template = 'price_alert' and status <> 'suppressed' and status <> 'failed' and event_id is distinct from $2 and created_at >= date_trunc('month', now(), 'Australia/Sydney')`, [x.user_id, ev])).rows[0].n;
      const until = quietUntil(c.now, x.timezone, x.quiet_start, x.quiet_end);
      if (used >= x.sms_per_month) await tx.query(`update notification_deliveries set status = 'suppressed', last_error = 'monthly SMS allowance used' where event_id = $1 and channel = 'sms'`, [ev]);
      else if (until) await tx.query(`update notification_deliveries set next_attempt_at = $2 where event_id = $1 and channel = 'sms'`, [ev, until]);
    }
  }
  return sent;
}

export const money = (c: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(c / 100);

export function describeAlert(d: { item: string; retailer: string; type: string; price_cents: number | null; previous_cents: number | null; searched?: boolean }): { title: string; body: string } {
  const p = d.price_cents === null ? null : money(d.price_cents);
  if (d.type === "back_in_stock") return { title: `${d.item} is back in stock`, body: `${d.retailer} has it${p ? ` at ${p}` : ""}.` };
  const was = d.previous_cents && d.price_cents && d.previous_cents !== d.price_cents ? d.previous_cents : null;
  const pct = was ? Math.round((Math.abs(d.price_cents! - was) / was) * 1000) / 10 : null;
  const dir = was ? (d.price_cents! < was ? "down" : "up") : null;
  const title = d.type === "cheapest_retailer" ? `${d.retailer} now has the lowest price for ${d.item}` : d.type === "new_low" ? `New lowest price we have seen for ${d.item}` : `${d.item} is ${p} at ${d.retailer}`;
  return { title, body: `${p} at ${d.retailer}${was ? `, ${dir} ${pct}% from ${money(was)}` : ""}.${d.searched ? " We found this price in search results and haven't confirmed it at the store." : ""}` };
}

/** If now falls in the customer's quiet hours, returns when they end. */
export function quietUntil(now: Date, tz: string, start: string | null, end: string | null): Date | null {
  if (!start || !end || start === end) return null;
  const mins = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(now).split(":").map(Number) as [number, number];
  const t = h * 60 + m, s = mins(start), e = mins(end);
  if (!(s < e ? t >= s && t < e : t >= s || t < e)) return null;
  return new Date(now.getTime() + (((e - t + 1440) % 1440) || 1440) * 60_000);
}
