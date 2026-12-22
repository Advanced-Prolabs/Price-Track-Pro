import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { changePlan, subscribe } from "@/actions/billing";
import { ActionForm, Submit } from "@/components/client";
import { Button, ButtonLink, Card, Notice, PageHead } from "@/components/ui";
import { PAID_FIELDS, payments, PLAN_FIELDS, salesOpen, type PaidPlan } from "@/lib/billing";
import { gstRegistered } from "@/lib/billing/gst";
import { BillingError, type ChangePreview, type CouponTerms, type PlanTerms } from "@/lib/billing/provider";
import { billingMessage, changeTerms, discounted, discountText, subscribeTerms } from "@/lib/billing/terms";
import { date, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import { needsNoPlan } from "@/lib/types";
export const metadata: Metadata = { title: "Confirm your plan" };

const Row = ({ name, children }: { name: string; children: React.ReactNode }) => <div className="flex justify-between gap-6 py-2.5"><dt className="text-muted">{name}</dt><dd className="num text-right font-medium">{children}</dd></div>;
export default async function Confirm({ searchParams }: { searchParams: Promise<{ plan?: string; coupon?: string }> }) {
  const { db, user, entitlement: e } = await requireUser(), q = await searchParams, pay = payments(), code = q.coupon?.trim();
  const [gst, open, { data: plan }, { data: paid }] = await Promise.all([gstRegistered(db), salesOpen(), db.from("subscription_plans").select(PLAN_FIELDS).eq("code", q.plan ?? "").eq("is_trial", false).maybeSingle<PlanTerms>(), db.from("subscriptions").select(PAID_FIELDS).eq("user_id", user.id).eq("source", "provider").in("status", ["active", "past_due"]).maybeSingle<PaidPlan>()]);
  if (!plan) notFound(); if (needsNoPlan(e) && !paid) redirect("/subscription");
  let problem = pay && (paid || open) ? null : billingMessage("billing_closed"), change: ChangePreview | null = null, coupon: CouponTerms | null = null, couponProblem: string | null = null;
  if (pay && paid) try { change = await pay.previewChange(paid.provider_subscription_id, plan); } catch (err) { if (!(err instanceof BillingError)) console.error("billing preview", err); problem = billingMessage(err instanceof BillingError ? err.code : ""); }
  else if (code) { const r = await db.rpc("check_coupon", { p_code: code }); coupon = r.data as CouponTerms | null; if (!coupon) couponProblem = billingMessage(r.error?.message ?? "coupon_not_valid"); }
  const today = change ? change.dueCents : discounted(plan.price_cents, coupon), terms = change ? changeTerms(plan, change, gst) : subscribeTerms(plan, coupon, gst);
  return <div className="max-w-xl"><PageHead title={paid ? `Change to ${plan.name}` : `Start the ${plan.name} plan`} lead="Check the details before you agree." />
    {problem ? <><Notice tone="warn">{problem}</Notice><ButtonLink href="/subscription" kind="secondary" className="mt-4">Back to subscription</ButtonLink></> : <Card>
      <dl className="divide-y divide-line/70">
        <Row name="Plan">{plan.name}</Row><Row name="Price">{money(plan.price_cents)} a {plan.billing_interval}{gst && ", including GST"}</Row><Row name="Contract">Subscription, paid every {plan.billing_interval}</Row>
        {coupon && <Row name={`Code ${coupon.code}`}>{discountText(coupon)}</Row>}
        <Row name="Charged today">{today === 0 ? "$0" : money(today)}</Row>
        <Row name="Starts">{change?.kind === "at_renewal" ? date(change.startsAt) : "As soon as payment goes through"}</Row><Row name="Renews">Automatically every {plan.billing_interval}, until you cancel</Row><Row name="To cancel">Use the button on your subscription page. No notice needed</Row>
      </dl>
      {change?.kind === "now" && <p className="mt-3 text-sm text-muted">Today&apos;s amount takes off the unused part of your {paid!.plan.name} plan.</p>}
      {change?.kind === "at_renewal" && <p className="mt-3 text-sm text-muted">You keep {paid!.plan.name} until then. If you track more than {plan.name} allows, the extra products are paused, not deleted.</p>}
      {!paid && e?.source === "trial" && <p className="mt-3 text-sm text-muted">Your free trial would run to {date(e.ends_at)}. It ends when this plan starts.</p>}
      {!paid && e?.source === "subscription" && <p className="mt-3 text-sm text-muted">This replaces the free {e.plan.name} access on your account, which would run to {date(e.ends_at)}.</p>}
      {!paid && <form method="get" className="mt-5 flex items-end gap-2"><input type="hidden" name="plan" value={plan.code} /><label className="grow"><span className="mb-1.5 block text-[15px] font-medium">Discount code (optional)</span><input name="coupon" defaultValue={code} maxLength={60} autoComplete="off" className="min-h-11 w-full rounded-lg border border-line bg-card px-3" /></label><Button kind="secondary">Apply</Button></form>}
      {couponProblem && <p role="alert" className="mt-2 text-sm text-up">{couponProblem}</p>}
      <ActionForm action={paid ? changePlan : subscribe} className="mt-6 border-t border-line pt-5">
        <input type="hidden" name="plan" value={plan.code} /><input type="hidden" name="price" value={plan.price_cents} /><input type="hidden" name="gst" value={String(gst)} />{coupon && <input type="hidden" name="coupon" value={coupon.code} />}
        {change && <><input type="hidden" name="at" value={change.prorationDate} /><input type="hidden" name="due" value={change.dueCents} /><input type="hidden" name="kind" value={change.kind} /></>}
        <label className="flex gap-3 text-[15px]"><input type="checkbox" name="agree" required className="mt-1 size-5 shrink-0" /><span>{terms}</span></label>
        <div className="mt-5 flex flex-wrap gap-3"><Submit busy="One moment…">{!paid ? "Continue to payment" : change?.kind === "now" ? `Pay ${money(today)} and change` : "Change at renewal"}</Submit><ButtonLink href="/subscription" kind="secondary">Not now</ButtonLink></div>
      </ActionForm></Card>}</div>;
}
