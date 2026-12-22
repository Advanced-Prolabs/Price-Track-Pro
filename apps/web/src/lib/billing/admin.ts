import "server-only";
import { gstRegistered } from "./gst";
import { payments, billingDb, PLAN_FIELDS } from "./index";
import { BillingError, type CouponTerms, type PlanTerms } from "./provider";
import { syncInvoice, syncSubscription } from "./sync";
import { billingMessage } from "./terms";

/** For the admin area. The caller must already have checked the permission and written the audit record. */
export type Result = { ok: true } | { ok: false; message: string };
type Pay = NonNullable<ReturnType<typeof payments>>;
async function run(fn: (pay: Pay, db: ReturnType<typeof billingDb>) => Promise<void>): Promise<Result> {
  const pay = payments();
  if (!pay) return { ok: false, message: "Payments aren't connected yet. Add the Stripe keys first." };
  try { await fn(pay, billingDb()); return { ok: true }; }
  catch (e) { console.error("billing admin", e); return { ok: false, message: e instanceof BillingError ? billingMessage(e.code) : `The payment provider refused: ${(e as Error).message}` }; }
}
const one = async <T>(q: PromiseLike<{ data: unknown; error: { message: string } | null }>, what: string): Promise<T> => { const { data, error } = await q; if (error) throw new Error(error.message); if (!data) throw new Error(`${what} not found`); return data as T; };

export const refundInvoice = (o: { invoiceId: string; amountCents: number; reason: string; idempotencyKey: string }) => run(async (pay, db) => {
  const i = await one<{ provider_invoice_id: string; status: string; total_cents: number; refunded_cents: number }>(db.from("invoices").select("provider_invoice_id,status,total_cents,refunded_cents").eq("id", o.invoiceId).eq("provider", pay.name).maybeSingle(), "invoice");
  if (!["paid", "partially_refunded"].includes(i.status)) throw new Error("only a paid invoice can be refunded");
  if (!Number.isInteger(o.amountCents) || o.amountCents < 1 || o.amountCents > i.total_cents - i.refunded_cents) throw new Error("the amount is more than what is left to refund");
  if (!o.idempotencyKey) throw new Error("an idempotency key is required");
  await pay.refund({ invoiceRef: i.provider_invoice_id, cents: o.amountCents, reason: o.reason, key: o.idempotencyKey });
  // The money has moved, so a failure here must not look like a failed refund. The webhook repeats this step.
  await syncInvoice(db, pay, i.provider_invoice_id).catch((e) => console.error("billing refund sync", e));
});
/** Call after a plan's price, currency, interval or GST setting changes. Existing subscribers keep their price. */
export const syncPlanPrice = (planId: string) => run(async (pay, db) => {
  const plan = await one<PlanTerms & { is_trial: boolean }>(db.from("subscription_plans").select(`${PLAN_FIELDS},is_trial`).eq("id", planId).maybeSingle(), "plan");
  if (plan.is_trial) return;
  const { error } = await db.from("subscription_plans").update({ provider_price_id: await pay.ensurePrice(plan) }).eq("id", planId);
  if (error) throw new Error(error.message);
});
export const syncCoupon = (couponId: string) => run(async (pay, db) => {
  const c = await one<CouponTerms>(db.from("coupons").select("*").eq("id", couponId).maybeSingle(), "coupon");
  const { error } = await db.from("coupons").update({ provider_coupon_id: await pay.ensureCoupon(c, "AUD") }).eq("id", couponId);
  if (error) throw new Error(error.message);
});
export const cancelProviderSubscription = (o: { subscriptionId: string; atPeriodEnd: boolean }) => run(async (pay, db) => {
  const s = await one<{ provider_subscription_id: string }>(db.from("subscriptions").select("provider_subscription_id").eq("id", o.subscriptionId).eq("source", "provider").maybeSingle(), "subscription");
  await pay.cancel(s.provider_subscription_id, o.atPeriodEnd);
  await syncSubscription(db, pay, s.provider_subscription_id).catch((e) => console.error("billing cancel sync", e));
});
/** Copies a customer's subscription again, for when the two sides look different. */
export const resyncSubscription = (subscriptionId: string) => run(async (pay, db) => {
  const s = await one<{ provider_subscription_id: string }>(db.from("subscriptions").select("provider_subscription_id").eq("id", subscriptionId).eq("source", "provider").maybeSingle(), "subscription");
  await syncSubscription(db, pay, s.provider_subscription_id);
});
/** Call after the business's GST registration changes. Safe to run again: it sets every running subscription to the current answer. */
export const syncGstSetting = () => run(async (pay, db) => {
  const gst = await gstRegistered(db), failed: string[] = [];
  let last = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = await one<{ id: string; provider_subscription_id: string }[]>(db.from("subscriptions").select("id,provider_subscription_id").eq("source", "provider").eq("provider", pay.name).in("status", ["active", "past_due", "incomplete"]).gt("id", last).order("id").limit(100), "subscriptions");
    if (!rows.length) break;
    last = rows.at(-1)!.id;
    // A few at a time, to stay inside the provider's rate limit.
    for (let n = 0; n < rows.length; n += 5) await Promise.all(rows.slice(n, n + 5).map((r) => pay.setGst(r.provider_subscription_id, gst).catch((e) => { console.error("billing gst", r.id, e); failed.push(r.id); })));
  }
  if (failed.length) throw new Error(`${failed.length} subscriptions could not be updated. Run it again.`);
});
export const providerHealth = () => run(async (pay) => { await pay.health(); });
