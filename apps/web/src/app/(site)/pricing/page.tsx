import type { Metadata } from "next";
import { PlanGrid } from "@/components/plans";
import { ButtonLink, PageHead } from "@/components/ui";
import { every } from "@/lib/format";
import { supabase } from "@/lib/supabase/server";
import type { Plan } from "@/lib/types";
export const metadata: Metadata = { title: "Pricing" };
export default async function Pricing() {
  const { data } = await (await supabase()).from("subscription_plans").select("id,code,name,description,price_cents,currency,gst_inclusive,billing_interval,max_products,max_listings_per_product,min_interval_minutes,sms_per_month,history_days,features,is_trial,sort_order").order("sort_order").returns<Plan[]>();
  const trial = data?.find((p) => p.is_trial);
  return <div className="mx-auto max-w-6xl px-5 py-12"><PageHead title="Plans" lead={trial ? `Every account can start with a 30-day free trial: ${trial.max_products} products, checked ${every(trial.min_interval_minutes)}. No card needed, and nothing is charged when it ends.` : undefined} /><PlanGrid plans={data ?? []} action={() => <ButtonLink href="/register" className="w-full">Start with a free trial</ButtonLink>} /><p className="mt-6 max-w-3xl text-sm text-muted">Some stores limit how often they can be checked, or do not allow it. We follow each store&apos;s rules, so a check can be less frequent than your plan allows.</p></div>;
}
