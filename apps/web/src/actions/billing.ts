"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { FormState } from "@/components/client";
import { billingDb, PAID_FIELDS, payments, PLAN_FIELDS, salesOpen, type PaidPlan } from "@/lib/billing";
import { gstRegistered } from "@/lib/billing/gst";
import { BillingError, type CouponTerms, type PlanTerms } from "@/lib/billing/provider";
import { syncSubscription } from "@/lib/billing/sync";
import { billingMessage, changeTerms, subscribeTerms } from "@/lib/billing/terms";
import { APP_URL } from "@/lib/env";
import { requireUser } from "@/lib/session";

type Ctx = Awaited<ReturnType<typeof requireUser>> & { pay: NonNullable<ReturnType<typeof payments>> };
/** Turns every refusal into a message, and hides anything unexpected behind a plain one. */
async function guarded(fn: (c: Ctx) => Promise<string>): Promise<FormState> {
  const user = await requireUser(), pay = payments();
  if (user.viewing) return { message: "You are viewing as a customer, so nothing can be changed." };
  if (!pay) return { message: billingMessage("billing_closed") };
  let to: string;
  try { to = await fn({ ...user, pay }); }
  catch (e) { if (e instanceof BillingError) return { message: billingMessage(e.code) }; console.error("billing", e); return { message: "The payment service didn't answer as expected. Check your subscription page before you try again." }; }
  // Redirect here, not in the form: refreshing the page can remove the form before it could move on.
  revalidatePath("/", "layout"); redirect(to);
}
const ok = <T>(r: { data: unknown; error: { message: string } | null }) => { if (r.error) throw new BillingError(r.error.message); return r.data as T; };
const planFrom = async ({ db }: Ctx, f: FormData) => { const p = ok<PlanTerms | null>(await db.from("subscription_plans").select(PLAN_FIELDS).eq("code", String(f.get("plan"))).eq("is_trial", false).maybeSingle()); if (!p) throw new BillingError("plan_not_available"); return p; };
const paidPlan = async ({ db, user }: Ctx) => { const s = ok<PaidPlan | null>(await db.from("subscriptions").select(PAID_FIELDS).eq("user_id", user.id).eq("source", "provider").in("status", ["active", "past_due"]).maybeSingle()); if (!s) throw new BillingError("no_plan"); return s; };
/** The webhook does this too. Doing it now means the next page is already right. */
const copyBack = (pay: Ctx["pay"], ref: string) => syncSubscription(billingDb(), pay, ref).catch((e) => console.error("billing sync", e));
const agreed = (f: FormData) => { if (f.get("agree") !== "on") throw new BillingError("not_agreed"); };
/** The words stored must be the words shown, so a GST change in between asks the customer to look again. */
const gstShown = async ({ db }: Ctx, f: FormData) => { const gst = await gstRegistered(db); if (String(gst) !== f.get("gst")) throw new BillingError("price_changed"); return gst; };
const cents = z.coerce.number().int().min(0);

export async function subscribe(_: FormState, f: FormData): Promise<FormState> {
  return guarded(async (c) => {
    agreed(f);
    if (!(await salesOpen())) throw new BillingError("billing_closed");
    const gst = await gstShown(c, f), plan = await planFrom(c, f), code = String(f.get("coupon") ?? "").trim() || null;
    if (plan.price_cents !== cents.parse(f.get("price"))) throw new BillingError("price_changed");
    const coupon = code ? ok<CouponTerms | null>(await c.db.rpc("check_coupon", { p_code: code })) : null;
    if (code && !coupon) throw new BillingError("coupon_not_valid");
    const terms = subscribeTerms(plan, coupon, gst);
    const a = ok<{ agreement_id: string; coupon_id: string | null }>(await c.db.rpc("agree_to_billing", { p_plan: plan.code, p_action: "subscribe", p_price_cents: plan.price_cents, p_wording: terms, p_coupon: code }));
    const full = a.coupon_id ? ok<CouponTerms>(await billingDb().from("coupons").select("*").eq("id", a.coupon_id).single()) : null;
    const known = ok<{ provider_customer_id: string }[]>(await c.db.from("subscriptions").select("provider_customer_id").eq("user_id", c.user.id).eq("provider", c.pay.name).order("created_at", { ascending: false }).limit(1))[0];
    return await c.pay.startCheckout({ userId: c.user.id, email: c.user.email!, customerId: known?.provider_customer_id ?? null, plan, coupon: full, agreementId: a.agreement_id, terms, gst, successUrl: `${APP_URL}/subscription/return?session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${APP_URL}/subscription?done=stopped` });
  });
}
export async function changePlan(_: FormState, f: FormData): Promise<FormState> {
  return guarded(async (c) => {
    agreed(f);
    const gst = await gstShown(c, f), [plan, s] = [await planFrom(c, f), await paidPlan(c)], at = cents.parse(f.get("at")), now = Math.floor(Date.now() / 1000);
    // The amount shown is worked out for one moment. It is honoured for an hour.
    if (at > now || at < now - 3600) throw new BillingError("price_changed");
    const v = await c.pay.previewChange(s.provider_subscription_id, plan, at);
    if (plan.price_cents !== cents.parse(f.get("price")) || v.dueCents !== cents.parse(f.get("due")) || v.kind !== f.get("kind")) throw new BillingError("price_changed");
    const a = ok<{ agreement_id: string }>(await c.db.rpc("agree_to_billing", { p_plan: plan.code, p_action: "change_plan", p_price_cents: plan.price_cents, p_wording: changeTerms(plan, v, gst) }));
    const { payUrl } = await c.pay.changePlan(s.provider_subscription_id, plan, v, a.agreement_id);
    await copyBack(c.pay, s.provider_subscription_id);
    return payUrl ?? `/subscription?done=${v.kind === "now" ? "changed" : "scheduled"}`;
  });
}
export async function cancelPlan(): Promise<FormState> {
  return guarded(async (c) => { const s = await paidPlan(c); await c.pay.cancel(s.provider_subscription_id, true); await copyBack(c.pay, s.provider_subscription_id); return "/subscription?done=cancelled"; });
}
export async function keepPlan(): Promise<FormState> {
  return guarded(async (c) => { const s = await paidPlan(c); await c.pay.keepPlan(s.provider_subscription_id); await copyBack(c.pay, s.provider_subscription_id); return "/subscription?done=kept"; });
}
export async function updateCard(): Promise<FormState> {
  return guarded(async (c) => c.pay.cardUpdateUrl((await paidPlan(c)).provider_customer_id, `${APP_URL}/subscription`));
}
