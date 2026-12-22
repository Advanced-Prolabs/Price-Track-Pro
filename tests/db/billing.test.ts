import http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PlanTerms } from "../../apps/web/src/lib/billing/provider";
import { stripeFromEnv, type StripeProvider } from "../../apps/web/src/lib/billing/stripe";
import { handleEvent, syncSubscription } from "../../apps/web/src/lib/billing/sync";
import { FakeStripe } from "../billing/fake-stripe";
import { admin, anon, db, makeListing, makeUser, watch } from "./helpers";

const fake = new FakeStripe("whsec_test"); let pay: StripeProvider, hook: http.Server, failNext = 0;
type U = Awaited<ReturnType<typeof makeUser>>;
let gst = true;
const env = () => ({ STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_API_BASE: fake.url });
beforeAll(async () => {
  await fake.start(); pay = stripeFromEnv(env())!;
  // Does what app/api/webhooks/stripe/route.ts does.
  hook = http.createServer(async (q, r) => {
    let b = ""; for await (const x of q) b += x;
    let e; try { e = pay.readEvent(b, String(q.headers["stripe-signature"])); } catch { r.writeHead(400); return r.end(); }
    if (failNext-- > 0) { r.writeHead(500); return r.end(); }
    try { if (e) await handleEvent(admin, pay, e); r.writeHead(200); } catch { r.writeHead(500); } r.end();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => hook.once("listening", r));
  fake.webhookUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}/`;
});
beforeEach(() => { fake.bank = "approve"; gst = true; fake.down = false; failNext = 0; });
afterAll(async () => { hook.closeAllConnections(); hook.close(); await fake.stop(); await db.end(); });

const plan = async (code: string) => (await db.query(`select * from subscription_plans where code = $1`, [code])).rows[0] as PlanTerms;
const row = async (u: U) => (await db.query(`select s.*, p.code from subscriptions s join subscription_plans p on p.id = s.plan_id where user_id = $1 and source = 'provider' order by s.created_at desc`, [u.id])).rows[0];
const entitled = async (u: U) => (await u.client.rpc("my_entitlement")).data as { source: string; plan: { code: string } } | null;
const titles = async (u: U) => (await db.query(`select title from notification_events where user_id = $1 order by created_at`, [u.id])).rows.map((r) => r.title as string);
const checkout = async (u: U, code: string, coupon: Parameters<StripeProvider["startCheckout"]>[0]["coupon"] = null, customerId: string | null = null) =>
  (await pay.startCheckout({ userId: u.id, email: u.email, customerId, plan: await plan(code), coupon, agreementId: crypto.randomUUID(), terms: "terms", gst, successUrl: "http://x/ok", cancelUrl: "http://x/no" })).split("/").pop()!;
const buy = async (u: U, code: string, coupon?: Parameters<typeof checkout>[2]) => fake.pay(await checkout(u, code, coupon));
const settled = (f: () => Promise<unknown>) => expect.poll(f, { timeout: 5000 });

describe("starting a plan", () => {
  it("gives access after payment, ends the trial and records a GST invoice", async () => {
    const u = await makeUser({ trial: true }), { sub, inv } = await buy(u, "pro");
    expect(await entitled(u)).toMatchObject({ source: "subscription", plan: { code: "pro" } });
    expect(await row(u)).toMatchObject({ code: "pro", status: "active", price_cents: 999, billing_interval: "month", provider_subscription_id: sub.id, cancel_at_period_end: false });
    expect((await db.query(`select status from trial_records where user_id = $1`, [u.id])).rows[0].status).toBe("converted");
    expect((await u.client.from("invoices").select("*")).data).toMatchObject([{ provider_invoice_id: inv.id, status: "paid", total_cents: 999, gst_cents: 91, currency: "AUD" }]);
    expect(await titles(u)).toEqual(["Your Pro plan has started"]);
    expect(fake.table("customers").get(sub.customer)!.invoice_settings.custom_fields).toEqual([{ name: "Document", value: "Tax invoice" }]);
  });
  it("mentions no GST until the business is registered", async () => {
    const u = await makeUser(); gst = false; const { sub } = await buy(u, "basic");
    expect(sub.default_tax_rates).toEqual([]); expect(fake.table("customers").get(sub.customer)!.invoice_settings.custom_fields).toBe(""); expect((await db.query(`select gst_cents from invoices where user_id = $1`, [u.id])).rows[0].gst_cents).toBe(0);
  });
  it("adds GST to a running plan, even with a change waiting, and takes it off again", async () => {
    const u = await makeUser(); gst = false; const { sub } = await buy(u, "pro"), basic = await plan("basic"), heading = () => fake.table("customers").get(sub.customer)!.invoice_settings.custom_fields;
    await pay.setGst(sub.id, true); expect((await fake.renew(sub.id))).toMatchObject({ total: 999, total_taxes: [{ amount: 91 }] }); expect(heading()).toEqual([{ name: "Document", value: "Tax invoice" }]);
    await pay.setGst(sub.id, false); expect((await fake.renew(sub.id))!.total_taxes).toEqual([]); expect(heading()).toBe("");
    // The stand-in moves dates ahead of the clock when it renews, so the waiting change is tried on a fresh plan.
    const v = await makeUser(), b = await buy(v, "pro"); await pay.changePlan(b.sub.id, basic, await pay.previewChange(b.sub.id, basic), crypto.randomUUID()); await pay.setGst(b.sub.id, true);
    expect(await fake.renew(b.sub.id)).toMatchObject({ total: 499, total_taxes: [{ amount: 45 }] }); expect((await row(v)).code).toBe("basic");
  });
  it("gives nothing before payment", async () => { const u = await makeUser(); await checkout(u, "pro"); expect(await entitled(u)).toBeNull(); expect(await row(u)).toBeUndefined(); });
  it("keeps only one payment page open and refuses a second plan", async () => {
    const u = await makeUser(), first = await checkout(u, "basic"), second = await checkout(u, "pro");
    await expect(fake.pay(first)).rejects.toThrow("session_closed"); await fake.pay(second);
    await expect(checkout(u, "basic")).rejects.toThrow("already_subscribed");
  });
  it("cancels a second plan that slips through and asks a person to refund it", async () => {
    const u = await makeUser(), a = await buy(u, "basic"), s = fake.table("subscriptions");
    const second = { ...structuredClone(a.sub), id: `sub_dup${Date.now()}` }; s.set(second.id, second);
    await fake.send("customer.subscription.created", second); await fake.send("customer.subscription.updated", second);
    expect(second.status).toBe("canceled"); expect(s.get(a.sub.id)!.status).toBe("active"); expect((await entitled(u))?.plan.code).toBe("basic");
    expect((await db.query(`select subject from support_requests where user_id = $1`, [u.id])).rows).toEqual([{ subject: "Second plan cancelled, refund needed" }]);
  });
  it("stops a payment that arrives after the account was deleted", async () => {
    const u = await makeUser(), id = await checkout(u, "basic"); await u.client.rpc("delete_my_account"); const { sub } = await fake.pay(id);
    expect(fake.table("subscriptions").get(sub.id)!.status).toBe("canceled");
    expect((await db.query(`select 1 from support_requests where message like '%' || $1 || '%'`, [sub.id])).rowCount).toBe(1);
  });
  it("replaces free access given by an administrator", async () => {
    const u = await makeUser({ plan: "premium" }); await buy(u, "basic");
    expect((await entitled(u))?.plan.code).toBe("basic");
    expect((await db.query(`select status from subscriptions where user_id = $1 and source = 'admin_grant'`, [u.id])).rows[0].status).toBe("expired");
  });
});

describe("events", () => {
  it("rejects a wrong, missing or old signature", async () => {
    const body = fake.event("customer.subscription.updated", { id: "sub_x" }), post = async (sig: string) => (await fetch(fake.webhookUrl!, { method: "POST", headers: { "stripe-signature": sig }, body })).status;
    expect(await post("t=1,v1=00")).toBe(400); expect(await post("")).toBe(400); expect(await post(fake.sign(body, Math.floor(Date.now() / 1000) - 3600))).toBe(400); expect(await post(fake.sign(body + " "))).toBe(400);
  });
  it("handles the same event once", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), body = fake.event("customer.subscription.updated", sub), before = fake.calls.length;
    await fake.send("", {}, body); const once = fake.calls.length; await fake.send("", {}, body);
    expect(once).toBeGreaterThan(before); expect(fake.calls.length).toBe(once);
    expect((await db.query(`select 1 from payment_events where provider_event_id = $1`, [JSON.parse(body).id])).rowCount).toBe(1); expect(await titles(u)).toHaveLength(1);
  });
  it("asks for the event again after a failure, then finishes it", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), body = fake.event("customer.subscription.updated", sub), get = async () => (await db.query(`select processed_at, error from payment_events where provider_event_id = $1`, [JSON.parse(body).id])).rows[0];
    fake.down = true; expect(await fake.send("", {}, body)).toBe(500); expect((await get()).processed_at).toBeNull(); expect((await get()).error).toBeTruthy();
    fake.down = false; expect(await fake.send("", {}, body)).toBe(200); expect((await get()).processed_at).toBeTruthy(); expect((await get()).error).toBeNull();
  });
  it("ignores an older copy that arrives late", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), old = (await db.query(`select clock_timestamp() t`)).rows[0].t, s = await pay.subscription(sub.id);
    await pay.cancel(sub.id, true); await syncSubscription(admin, pay, sub.id);
    expect((await admin.rpc("billing_sync_subscription", { s, p_at: old })).data).toBe("stale"); expect((await row(u)).cancel_at_period_end).toBe(true);
  });
  it("stores no personal details from the provider", async () => { const { rows } = await db.query(`select distinct k from payment_events, jsonb_object_keys(payload) k where provider = 'stripe'`); expect(rows).toEqual([{ k: "object" }]); });
});

describe("renewal and failed payment", () => {
  it("renews, warns once when a card fails, keeps access for the grace period, then stops", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), first = (await row(u)).current_period_end;
    await fake.renew(sub.id); expect((await row(u)).current_period_end > first).toBe(true);
    fake.bank = "decline"; const inv = (await fake.renew(sub.id))!; let s = await row(u); const grace = s.grace_until;
    expect(s.status).toBe("past_due"); expect(Math.round((grace - Date.now()) / 864e5)).toBe(7); expect((await entitled(u))?.plan.code).toBe("pro");
    await fake.send("invoice.payment_failed", inv); s = await row(u); expect(s.grace_until).toEqual(grace);
    expect((await titles(u)).filter((t) => t === "Your payment did not go through")).toHaveLength(1);
    await db.query(`update subscriptions set grace_until = now() - interval '1 minute' where id = $1`, [s.id]); expect(await entitled(u)).toBeNull();
    await fake.settle(inv.id); expect(await row(u)).toMatchObject({ status: "active", grace_until: null }); expect((await entitled(u))?.plan.code).toBe("pro");
  });
  it("reminds before renewal, once, and not after cancelling", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), run = () => db.query(`select private.billing_maintenance()`), count = async () => (await titles(u)).filter((t) => t.includes("renews soon")).length;
    await run(); expect(await count()).toBe(0);
    await db.query(`update subscriptions set current_period_end = now() + interval '3 days' where provider_subscription_id = $1`, [sub.id]); await run(); await run(); expect(await count()).toBe(1);
    await db.query(`update subscriptions set current_period_end = now() + interval '4 days', cancel_at_period_end = true where provider_subscription_id = $1`, [sub.id]); await run(); expect(await count()).toBe(1);
  });
});

describe("cancelling and changing", () => {
  it("cancels at the end of the paid time, can be undone, then ends", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), sync = () => syncSubscription(admin, pay, sub.id);
    await pay.cancel(sub.id, true); await sync(); expect((await row(u)).cancel_at_period_end).toBe(true); expect((await entitled(u))?.plan.code).toBe("pro");
    await pay.keepPlan(sub.id); await sync(); expect((await row(u)).cancel_at_period_end).toBe(false);
    await pay.cancel(sub.id, true); await sync(); await fake.renew(sub.id); expect((await row(u)).status).toBe("cancelled"); expect(await entitled(u)).toBeNull();
    expect((await titles(u)).at(-1)).toBe("Your Pro plan has ended"); expect((await u.client.rpc("activate_trial")).error?.message).toBe("trial_already_used");
    await fake.pay(await checkout(u, "basic", null, sub.customer)); expect((await entitled(u))?.plan.code).toBe("basic");
  });
  it("charges the shown difference for a bigger plan and starts it at once", async () => {
    const u = await makeUser(), { sub } = await buy(u, "basic"), premium = await plan("premium"), v = await pay.previewChange(sub.id, premium);
    expect(v).toMatchObject({ kind: "now", dueCents: 1500 }); await pay.changePlan(sub.id, premium, v, crypto.randomUUID()); await syncSubscription(admin, pay, sub.id);
    expect(await row(u)).toMatchObject({ code: "premium", price_cents: 1999 }); await expect(pay.previewChange(sub.id, premium)).rejects.toThrow("same_plan");
  });
  it("keeps the old plan until a declined upgrade is paid", async () => {
    const u = await makeUser(), { sub } = await buy(u, "basic"), pro = await plan("pro"); fake.bank = "decline";
    const { payUrl } = await pay.changePlan(sub.id, pro, await pay.previewChange(sub.id, pro), crypto.randomUUID()); await syncSubscription(admin, pay, sub.id);
    expect(payUrl).toContain("/pay/in_"); expect((await row(u)).code).toBe("basic"); await fake.settle(payUrl!.split("/").pop()!); expect((await row(u)).code).toBe("pro");
  });
  it("moves to a smaller plan at renewal and pauses what no longer fits", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), basic = await plan("basic"), ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push(await watch(u.id, [], null, 720));
    const stores = []; for (let i = 0; i < 4; i++) stores.push((await makeListing()).listingId); const wide = await watch(u.id, stores);
    await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents, channels) values ($1, 'new_low', null, '{email}'), ($1, 'price_below', 100, '{sms}'), ($1, 'price_below', 200, '{email,sms}')`, [ids[0]]);
    const v = await pay.previewChange(sub.id, basic); expect(v).toMatchObject({ kind: "at_renewal", dueCents: 0 });
    await pay.changePlan(sub.id, basic, v, crypto.randomUUID()); await syncSubscription(admin, pay, sub.id);
    expect(await row(u)).toMatchObject({ code: "pro", scheduled_plan_id: basic.id }); expect((await db.query(`select 1 from monitored_products where user_id = $1 and status = 'active'`, [u.id])).rowCount).toBe(13);
    await fake.renew(sub.id); expect(await row(u)).toMatchObject({ code: "basic", price_cents: 499, scheduled_plan_id: null });
    const active = (await db.query(`select id, interval_minutes from monitored_products where user_id = $1 and status = 'active' order by created_at`, [u.id])).rows;
    expect(active.map((a) => a.id)).toEqual(ids.slice(0, 10)); expect(active.every((a) => a.interval_minutes === 1440)).toBe(true);
    expect((await db.query(`select status, channels from monitoring_rules where monitored_product_id = $1 order by threshold_cents nulls first`, [ids[0]])).rows).toEqual([{ status: "paused", channels: ["email"] }, { status: "active", channels: ["in_app", "email"] }, { status: "active", channels: ["email"] }]);
    await db.query(`update monitored_products set status = 'paused' where id = $1`, [ids[1]]);
    expect((await u.client.from("monitored_products").update({ status: "active" }).eq("id", wide)).error?.message).toBe("limit_listings");
    expect(await titles(u)).toContain("Some tracking was paused to fit your plan");
  });
  it("undoes a scheduled change, and cancels while one is waiting", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro"), basic = await plan("basic"), change = async () => { await pay.changePlan(sub.id, basic, await pay.previewChange(sub.id, basic), crypto.randomUUID()); await syncSubscription(admin, pay, sub.id); };
    await change(); await pay.keepPlan(sub.id); await syncSubscription(admin, pay, sub.id); expect((await row(u)).scheduled_plan_id).toBeNull();
    await change(); await pay.cancel(sub.id, true); await syncSubscription(admin, pay, sub.id); expect(await row(u)).toMatchObject({ scheduled_plan_id: null, cancel_at_period_end: true });
  });
  it("keeps the agreed price when the plan's price goes up", async () => {
    const u = await makeUser(), { sub } = await buy(u, "pro");
    await db.query(`update subscription_plans set price_cents = 1299 where code = 'pro'`);
    try { await fake.renew(sub.id); expect(await row(u)).toMatchObject({ code: "pro", price_cents: 999 }); const v = await makeUser(); await buy(v, "pro"); expect((await row(v)).price_cents).toBe(1299); } finally { await db.query(`update subscription_plans set price_cents = 999 where code = 'pro'`); }
  });
});

describe("refunds, disputes and coupons", () => {
  it("records part and full refunds from the provider, and never more than was paid", async () => {
    const u = await makeUser(), { inv } = await buy(u, "pro"), get = async () => (await db.query(`select status, refunded_cents from invoices where provider_invoice_id = $1`, [inv.id])).rows[0];
    const key = crypto.randomUUID(); await pay.refund({ invoiceRef: inv.id, cents: 400, reason: "part", key }); await pay.refund({ invoiceRef: inv.id, cents: 400, reason: "part", key });
    await settled(get).toEqual({ status: "partially_refunded", refunded_cents: 400 });
    await expect(pay.refund({ invoiceRef: inv.id, cents: 600, reason: "too much", key: crypto.randomUUID() })).rejects.toThrow();
    await pay.refund({ invoiceRef: inv.id, cents: 599, reason: "rest", key: crypto.randomUUID() }); await settled(get).toEqual({ status: "refunded", refunded_cents: 999 });
  });
  it("puts a dispute in the support queue once", async () => {
    const u = await makeUser(), { inv } = await buy(u, "pro"), d = { id: `dp_${Date.now()}`, payment_intent: inv.pi };
    await fake.send("charge.dispute.created", d); await fake.send("charge.dispute.created", d);
    expect((await db.query(`select subject from support_requests where message like '%' || $1 || '%'`, [d.id])).rows).toEqual([{ subject: "Card payment disputed" }]);
    expect((await u.client.from("support_requests").select("id")).data).toEqual([]);
  });
  it("applies a coupon, counts it once and stops at its limit", async () => {
    const code = `SAVE${Date.now()}`, c = (await db.query(`insert into coupons (code, percent_off, duration_months, max_redemptions) values ($1, 20, 3, 1) returning *`, [code])).rows[0], u = await makeUser(), other = await makeUser();
    expect((await u.client.rpc("check_coupon", { p_code: code.toLowerCase() })).data).toMatchObject({ code, percent_off: 20, duration_months: 3 });
    const { inv, sub } = await buy(u, "pro", c); expect(inv.total).toBe(799); await fake.renew(sub.id);
    expect((await db.query(`select redemptions from coupons where id = $1`, [c.id])).rows[0].redemptions).toBe(1); expect((await other.client.rpc("check_coupon", { p_code: code })).data).toBeNull();
  });
  it("limits guessing", async () => { const u = await makeUser(); let last; for (let i = 0; i < 21; i++) last = await u.client.rpc("check_coupon", { p_code: "NOPE" }); expect(last!.error?.message).toBe("rate_limited"); });
});

describe("agreement and access", () => {
  const agree = (u: U, o: object = {}) => u.client.rpc("agree_to_billing", { p_plan: "pro", p_action: "subscribe", p_price_cents: 999, p_wording: "I agree", ...o });
  it("stores what was agreed, at the current price only", async () => {
    const u = await makeUser(); expect((await agree(u)).error).toBeNull(); expect((await u.client.from("billing_agreements").select("wording,price_cents")).data).toEqual([{ wording: "I agree", price_cents: 999 }]);
    expect((await agree(u, { p_price_cents: 1 })).error?.message).toBe("price_changed"); expect((await agree(u, { p_plan: "trial", p_price_cents: 0 })).error?.message).toBe("plan_not_available"); expect((await agree(u, { p_coupon: "NOPE" })).error?.message).toBe("coupon_not_valid");
    await db.query(`update profiles set status = 'suspended' where id = $1`, [u.id]); expect((await agree(u)).error?.message).toBe("account_not_active");
  });
  it("lets no customer write billing records or read another's", async () => {
    const u = await makeUser(), v = await makeUser(); await buy(v, "pro"); await agree(v);
    for (const [fn, args] of [["billing_sync_subscription", { s: {}, p_at: new Date() }], ["billing_sync_invoice", { i: {}, p_at: new Date() }], ["billing_event_begin", { p_provider: "stripe", p_event: "x", p_type: "x", p_payload: {} }], ["billing_event_finish", { p_provider: "stripe", p_event: "x", p_user: null, p_error: null }], ["billing_raise_issue", { p_key: "x", p_user: null, p_subject: "xxx", p_message: "xxx" }], ["billing_clock", {}]] as const)
      for (const c of [u.client, anon()]) expect((await c.rpc(fn, args)).error?.code, fn).toBe("42501");
    for (const t of ["invoices", "billing_agreements", "subscriptions"]) { expect((await u.client.from(t).select("*")).data, t).toEqual([]); expect((await u.client.from(t).insert({ user_id: u.id })).error?.code, t).toBe("42501"); }
    for (const s of [undefined, "cs_other"]) expect(await pay.finishedCheckout([...fake.table("sessions").keys()].at(-1)!, s ?? u.id)).toBeNull();
  });
  it("can be reached only on this computer when a test address is set", () => { expect(() => stripeFromEnv({ ...env(), STRIPE_API_BASE: "https://evil.example" })).toThrow(); expect(stripeFromEnv({ STRIPE_SECRET_KEY: "x" })).toBeNull(); });
});
