import type { Metadata } from "next";
import { PlanGrid } from "@/components/plans";
import { Button, ButtonLink, Card, Notice, PageHead } from "@/components/ui";
import { date, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import type { Plan } from "@/lib/types";
export const metadata: Metadata = { title: "Subscription" };
export default async function Subscription() {
  const { db, user, entitlement: e } = await requireUser();
  const [{ data: plans }, { data: trial }, { data: invoices }] = await Promise.all([db.from("subscription_plans").select("id,code,name,description,price_cents,currency,gst_inclusive,billing_interval,max_products,max_listings_per_product,min_interval_minutes,sms_per_month,history_days,features,is_trial,sort_order").order("sort_order").returns<Plan[]>(), db.from("trial_records").select("started_at,ends_at,status").eq("user_id", user.id).maybeSingle(), db.from("invoices").select("id,number,total_cents,gst_cents,status,issued_at,hosted_url").eq("user_id", user.id).order("issued_at", { ascending: false })]);
  return <><PageHead title="Subscription" lead={e ? (e.source === "trial" ? `You're on the free trial. It ends on ${date(e.ends_at)} and does not turn into a paid plan.` : `You're on the ${e.plan.name} plan, paid up to ${date(e.ends_at)}.`) : "You don't have an active plan."} />
    {e && <Card className="mb-6"><h2 className="text-lg font-semibold">This month</h2><p className="num mt-1">{e.products_used} of {e.plan.max_products} products{e.plan.sms_per_month ? `, ${e.sms_used} of ${e.plan.sms_per_month} SMS alerts` : ""}</p>{trial && e.source === "trial" && <p className="text-sm text-muted">Trial started {date(trial.started_at)}</p>}</Card>}
    {!trial && !e && <Card className="mb-6 flex flex-wrap items-center justify-between gap-4"><p>You haven&apos;t used your 30-day free trial.</p><ButtonLink href="/welcome">Start free trial</ButtonLink></Card>}
    <div className="mb-4"><Notice tone="warn">Online payment isn&apos;t open yet. You can&apos;t be charged.</Notice></div><PlanGrid plans={plans ?? []} current={e?.plan.code} action={(p) => <Button disabled className="w-full">{p.code === e?.plan.code ? "Your plan" : "Not open yet"}</Button>} />
    {!!invoices?.length && <Card className="mt-6"><h2 className="mb-2 text-lg font-semibold">Invoices</h2><ul className="divide-y divide-line/70">{invoices.map((i) => <li key={i.id} className="num flex justify-between gap-4 py-2.5"><span>{date(i.issued_at)} {i.number}</span><span>{money(i.total_cents)} (GST {money(i.gst_cents)}), {i.status}{i.hosted_url && <a href={i.hosted_url} className="ml-3 text-brand underline">View</a>}</span></li>)}</ul></Card>}</>;
}
