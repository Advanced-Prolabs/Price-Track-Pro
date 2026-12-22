import type { Metadata } from "next";
import { cancelPlan, keepPlan, updateCard } from "@/actions/billing";
import { ActionForm, Submit } from "@/components/client";
import { PlanGrid } from "@/components/plans";
import { Button, ButtonLink, Card, Notice, PageHead } from "@/components/ui";
import { PAID_FIELDS, billingDb, payments, salesOpen, type PaidPlan } from "@/lib/billing";
import { syncSubscription } from "@/lib/billing/sync";
import { date, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import type { Plan } from "@/lib/types";
import { needsNoPlan } from "@/lib/types";
export const metadata: Metadata = { title: "Subscription" };

const DONE: Record<string, ["ok" | "warn", string]> = {
  started: ["ok", "Your plan has started. We've emailed you the details."], waiting: ["warn", "We're waiting for the payment service to confirm. Reload this page in a minute. Don't pay again."], stopped: ["warn", "You left the payment page. Nothing was charged."],
  changed: ["ok", "Your plan has changed."], scheduled: ["ok", "Your plan will change at your next renewal."], cancelled: ["ok", "Your plan is cancelled. You won't be charged again."], kept: ["ok", "Your plan will carry on as it is."],
};
const INVOICE: Record<string, string> = { open: "not paid yet", paid: "paid", void: "cancelled", uncollectible: "not paid", refunded: "refunded", partially_refunded: "partly refunded", draft: "being prepared" };

export default async function Subscription({ searchParams }: { searchParams: Promise<{ done?: string }> }) {
  const { db, user, entitlement: e, viewing } = await requireUser(), pay = payments(), { done } = await searchParams;
  const load = () => db.from("subscriptions").select(PAID_FIELDS).eq("user_id", user.id).eq("source", "provider").in("status", ["active", "past_due"]).maybeSingle<PaidPlan>();
  const [open, first, { data: plans }, { data: trial }, { data: invoices }] = await Promise.all([salesOpen(), load(), db.from("subscription_plans").select("id,code,name,description,price_cents,currency,gst_inclusive,billing_interval,max_products,max_listings_per_product,min_interval_minutes,sms_per_month,history_days,features,is_trial,sort_order").order("sort_order").returns<Plan[]>(), db.from("trial_records").select("started_at,ends_at,status").eq("user_id", user.id).maybeSingle(), db.from("invoices").select("id,number,total_cents,gst_cents,refunded_cents,status,issued_at,hosted_url").eq("user_id", user.id).order("issued_at", { ascending: false })]);
  let paid = first.data;
  // A renewal we have not heard about yet. Ask rather than show an old date.
  if (!viewing && pay && paid && new Date(paid.current_period_end) < new Date()) try { await syncSubscription(billingDb(), pay, paid.provider_subscription_id); paid = (await load()).data; } catch (err) { console.error("billing refresh", err); }
  const note = done ? DONE[done] : undefined, unpaid = invoices?.find((i) => i.status === "open" && i.hosted_url), current = paid?.plan.code ?? (e?.source === "subscription" ? e.plan.code : undefined);
  const lead = paid ? `You're on the ${paid.plan.name} plan at ${money(paid.price_cents)} a ${paid.billing_interval}.` : e?.source === "owner" ? "You own this service, so you use everything free, with no plan and no limits." : e?.source === "exempt" ? "You use everything free. You don't need a plan." : !e ? "You don't have an active plan." : e.source === "trial" ? `You're on the free trial. It ends on ${date(e.ends_at)} and does not turn into a paid plan.` : `You have free access to the ${e.plan.name} plan until ${date(e.ends_at)}.`;
  return <><PageHead title="Subscription" lead={lead} />
    {note && <div className="mb-6"><Notice tone={note[0]} role="status">{note[1]}</Notice></div>}
    {paid?.status === "past_due" && <div className="mb-6"><Notice tone="bad" role="alert">Your last payment didn&apos;t go through. {paid.grace_until && new Date(paid.grace_until) > new Date() ? `Pay by ${date(paid.grace_until)} to keep your plan running.` : "Price checks have stopped until it is paid."}</Notice></div>}
    {(paid || e) && <Card className="mb-6"><div className="flex flex-wrap items-start justify-between gap-4"><div>
      {e && <><h2 className="text-lg font-semibold">This month</h2><p className="num mt-1">{needsNoPlan(e) ? `${e.products_used} products and ${e.sms_used} SMS alerts, with no limit` : `${e.products_used} of ${e.plan.max_products} products${e.plan.sms_per_month ? `, ${e.sms_used} of ${e.plan.sms_per_month} SMS alerts` : ""}`}</p></>}
      {trial && e?.source === "trial" && <p className="text-sm text-muted">Trial started {date(trial.started_at)}</p>}
      {paid && <p className="mt-1 text-muted">{paid.cancel_at_period_end ? `Cancelled. It keeps working until ${date(paid.current_period_end)} and then stops.` : paid.scheduled ? `Changes to ${paid.scheduled.name} on ${date(paid.scheduled_at)}.` : paid.status === "active" ? `Renews on ${date(paid.current_period_end)}.` : ""}</p>}</div>
      {paid && pay && <div className="flex flex-wrap gap-2">
        {paid.status === "past_due" && unpaid && <a href={unpaid.hosted_url!} className="inline-flex min-h-11 items-center rounded-lg bg-brand px-4 text-[15px] font-semibold text-white hover:bg-brand-dark">Pay now</a>}
        <ActionForm action={updateCard}><Submit kind="secondary">Update card</Submit></ActionForm>
        {(paid.cancel_at_period_end || paid.scheduled) && <ActionForm action={keepPlan}><Submit kind="secondary">Keep {paid.plan.name}</Submit></ActionForm>}
        {!paid.cancel_at_period_end && <ActionForm action={cancelPlan} confirm={`Cancel your ${paid.plan.name} plan? You won't be charged again, and it keeps working until ${date(paid.current_period_end)}.`}><Submit kind="danger">Cancel plan</Submit></ActionForm>}</div>}</div></Card>}
    {!trial && !e && !paid && !invoices?.length && <Card className="mb-6 flex flex-wrap items-center justify-between gap-4"><p>You haven&apos;t used your 30-day free trial.</p><ButtonLink href="/welcome">Start free trial</ButtonLink></Card>}
    {(!needsNoPlan(e) || paid) && <>{!pay || (!paid && !open) ? <div className="mb-4"><Notice tone="warn">Online payment isn&apos;t open yet. You can&apos;t be charged.</Notice></div> : null}
    <PlanGrid plans={plans ?? []} current={current} action={(p) => p.code === paid?.plan.code || (p.code === current && !paid && !open) ? <Button disabled className="w-full">Your plan</Button> : !pay || (!paid && !open) ? <Button disabled className="w-full">Not open yet</Button>
      : p.code === paid?.scheduled?.code ? <Button disabled className="w-full">Starts {date(paid.scheduled_at)}</Button> : paid?.cancel_at_period_end || paid?.status === "past_due" ? <Button disabled className="w-full">{paid.status === "past_due" ? "Pay first to change" : "Keep your plan first"}</Button>
      : <ButtonLink href={`/subscription/confirm?plan=${p.code}`} kind={paid ? "secondary" : "primary"} className="w-full" aria-label={`Choose ${p.name}`}>Choose {p.name}</ButtonLink>} /></>}
    {!!invoices?.length && <Card className="mt-6"><h2 className="mb-2 text-lg font-semibold">Invoices</h2><ul className="divide-y divide-line/70">{invoices.map((i) => <li key={i.id} className="num flex flex-wrap justify-between gap-x-4 py-2.5"><span>{date(i.issued_at)} {i.number}</span><span>{money(i.total_cents)}{i.gst_cents > 0 && ` (GST ${money(i.gst_cents)})`}, {INVOICE[i.status] ?? i.status}{i.refunded_cents > 0 && ` ${money(i.refunded_cents)}`}{i.hosted_url && <a href={i.hosted_url} className="ml-3 text-brand underline">View<span className="sr-only"> invoice {i.number}</span></a>}</span></li>)}</ul></Card>}</>;
}
