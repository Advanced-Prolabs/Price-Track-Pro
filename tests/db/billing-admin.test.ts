import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { FakeStripe } from "../billing/fake-stripe";
import { db, env, makeUser } from "./helpers";

const fake = new FakeStripe("whsec_test"); let api: typeof import("../../apps/web/src/lib/billing/admin"), pay: NonNullable<ReturnType<typeof import("../../apps/web/src/lib/billing/index").payments>>;
beforeAll(async () => {
  await fake.start();
  for (const [k, v] of Object.entries({ NEXT_PUBLIC_SUPABASE_URL: env.API_URL, SUPABASE_SECRET_KEY: env.SECRET_KEY, STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_API_BASE: fake.url })) vi.stubEnv(k, v);
  api = await import("../../apps/web/src/lib/billing/admin"); pay = (await import("../../apps/web/src/lib/billing/index")).payments()!;
});
afterAll(async () => { vi.unstubAllEnvs(); await fake.stop(); await db.end(); });
/** No webhook is connected here, so these also show that the admin calls update our records by themselves. */
async function customer() {
  const u = await makeUser(), plan = (await db.query(`select * from subscription_plans where code = 'pro'`)).rows[0];
  const url = await pay.startCheckout({ userId: u.id, email: u.email, customerId: null, plan, coupon: null, agreementId: crypto.randomUUID(), terms: "terms", gst: false, successUrl: "http://x", cancelUrl: "http://x" });
  const { sub, inv } = await fake.pay(url.split("/").pop()!);
  const { syncInvoice } = await import("../../apps/web/src/lib/billing/sync"), { billingDb } = await import("../../apps/web/src/lib/billing/index"); await syncInvoice(billingDb(), pay, inv.id);
  return { sub, inv, invoiceId: (await db.query(`select id from invoices where provider_invoice_id = $1`, [inv.id])).rows[0].id as string, subscriptionId: (await db.query(`select id from subscriptions where provider_subscription_id = $1`, [sub.id])).rows[0].id as string };
}

it("refunds within what was paid", async () => {
  const c = await customer(), ask = (amountCents: number, idempotencyKey = crypto.randomUUID()) => api.refundInvoice({ invoiceId: c.invoiceId, amountCents, reason: "asked", idempotencyKey });
  expect(await ask(300)).toEqual({ ok: true }); expect((await db.query(`select status, refunded_cents from invoices where id = $1`, [c.invoiceId])).rows[0]).toEqual({ status: "partially_refunded", refunded_cents: 300 });
  for (const bad of [700, 0, -5, 1.5]) expect((await ask(bad)).ok, String(bad)).toBe(false); expect((await ask(1, "")).ok).toBe(false);
  expect(await ask(699)).toEqual({ ok: true }); expect((await ask(1)).ok).toBe(false); expect((await db.query(`select status from invoices where id = $1`, [c.invoiceId])).rows[0].status).toBe("refunded");
});
it("cancels at the end of the period or at once", async () => {
  const c = await customer(), get = async () => (await db.query(`select status, cancel_at_period_end c from subscriptions where id = $1`, [c.subscriptionId])).rows[0];
  expect(await api.cancelProviderSubscription({ subscriptionId: c.subscriptionId, atPeriodEnd: true })).toEqual({ ok: true }); expect(await get()).toEqual({ status: "active", c: true });
  expect(await api.cancelProviderSubscription({ subscriptionId: c.subscriptionId, atPeriodEnd: false })).toEqual({ ok: true }); expect((await get()).status).toBe("cancelled");
});
it("sends plan prices and coupons to the provider", async () => {
  const p = (await db.query(`insert into subscription_plans (code, name, price_cents, max_products, max_listings_per_product, min_interval_minutes, history_days, is_public) values ($1, 'Temp', 700, 1, 1, 60, 30, false) returning id`, [`tmp_${Date.now()}`])).rows[0].id, price = async () => (await db.query(`select provider_price_id r from subscription_plans where id = $1`, [p])).rows[0].r;
  expect(await api.syncPlanPrice(p)).toEqual({ ok: true }); const first = await price(); await db.query(`update subscription_plans set price_cents = 800 where id = $1`, [p]); expect(await api.syncPlanPrice(p)).toEqual({ ok: true });
  expect(await price()).not.toBe(first); expect(fake.table("prices").get(await price())!.unit_amount).toBe(800);
  await db.query(`update subscription_plans set gst_inclusive = false where id = $1`, [p]); expect(await api.syncPlanPrice(p)).toMatchObject({ ok: false });
  const c = (await db.query(`insert into coupons (code, amount_off_cents) values ($1, 100) returning id`, [`OFF${Date.now()}`])).rows[0].id; expect(await api.syncCoupon(c)).toEqual({ ok: true }); expect((await db.query(`select provider_coupon_id r from coupons where id = $1`, [c])).rows[0].r).toMatch(/^ptp_/);
  await db.query(`delete from subscription_plans where id = $1`, [p]);
});
it("sets every running subscription to the current GST answer, and says when one fails", async () => {
  const c = await customer(), { businessDetails } = await import("../../apps/web/src/lib/billing/gst"), { billingDb } = await import("../../apps/web/src/lib/billing/index");
  // Subscriptions left by other tests belong to another stand-in, so only this one can succeed.
  await db.query(`update subscriptions set status = 'expired' where source = 'provider' and id <> $1`, [c.subscriptionId]);
  const gst = (await businessDetails(billingDb()))?.gst_registered === true; fake.table("subscriptions").get(c.sub.id)!.default_tax_rates = gst ? [] : ["txr_old"];
  expect(await api.syncGstSetting()).toEqual({ ok: true }); expect(fake.table("subscriptions").get(c.sub.id)!.default_tax_rates).toHaveLength(gst ? 1 : 0);
  await db.query(`update subscriptions set provider_subscription_id = $2 where id = $1`, [c.subscriptionId, `sub_gone${Date.now()}`]); expect(await api.syncGstSetting()).toMatchObject({ ok: false });
});
it("reports an outage in words", async () => { expect(await api.providerHealth()).toEqual({ ok: true }); fake.down = true; expect((await api.providerHealth()).ok).toBe(false); fake.down = false; });
