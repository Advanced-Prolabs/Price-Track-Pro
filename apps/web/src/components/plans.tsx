import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { gstRegistered } from "@/lib/billing/gst";
import { every, money } from "@/lib/format";
import { supabase } from "@/lib/supabase/server";
import type { Plan } from "@/lib/types";
export async function PlanGrid({ plans, current, action }: { plans: Plan[]; current?: string; action: (p: Plan) => ReactNode }) {
  // Leaving the words out is harmless if the details cannot be read, so the prices still show.
  const gst = await gstRegistered(await supabase()).catch(() => false);
  return <ul className="grid gap-4 md:grid-cols-3">{plans.filter((p) => !p.is_trial).map((p) => <li key={p.id} className={`flex flex-col rounded-xl border bg-card p-6 ${p.code === current ? "border-brand ring-1 ring-brand" : "border-line"}`}>
    <h2 className="text-lg font-semibold">{p.name}</h2><p className="text-sm text-muted">{p.description}</p>
    <p className="num mt-4 text-3xl font-bold">{money(p.price_cents)}<span className="text-base font-normal text-muted"> a {p.billing_interval}</span></p><p className="text-sm text-muted">{gst ? "Includes GST" : ""}</p>
    <ul className="my-5 grid gap-2 text-[15px]">{[`${p.max_products} products`, `${p.max_listings_per_product} stores for each product`, `Checks up to ${every(p.min_interval_minutes)}, where the store allows it`, p.history_days >= 3650 ? "All recorded history" : `${p.history_days} days of history`, p.sms_per_month ? `Email and ${p.sms_per_month} SMS alerts a month` : "Email alerts", ...(p.features.includes("advanced_rules") ? ["New-low, cheapest-store and discount alerts"] : []), ...(p.features.includes("priority") ? ["Your checks go first"] : [])].map((t) => <li key={t} className="flex gap-2"><Check size={18} className="mt-0.5 shrink-0 text-brand" aria-hidden />{t}</li>)}</ul>
    <div className="mt-auto">{action(p)}</div></li>)}</ul>;
}
