import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { startTrial } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Notice } from "@/components/ui";
import { date, every, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import type { Plan } from "@/lib/types";
export const metadata: Metadata = { title: "Start your free trial" };
export default async function Welcome() {
  const { db, entitlement, profile, user, viewing } = await requireUser();
  if (viewing || entitlement || (profile.access_ends_at && new Date(profile.access_ends_at) <= new Date())) redirect("/dashboard");
  const [{ data: used }, { data: plans }] = await Promise.all([db.from("trial_records").select("ends_at").eq("user_id", user.id).maybeSingle(), db.from("subscription_plans").select("code,name,price_cents,max_products,min_interval_minutes,is_trial,sort_order").order("sort_order").returns<Plan[]>()]);
  const t = plans?.find((p) => p.is_trial), low = plans?.find((p) => !p.is_trial);
  if (used) return <><h1 className="text-2xl font-bold tracking-tight">Your free trial has ended</h1><p className="mt-2 text-muted">It ended on {date(used.ends_at)}. Nothing was charged.</p><Link href="/subscription" className="mt-5 inline-block font-semibold text-brand underline">See plans</Link></>;
  return <><h1 className="text-2xl font-bold tracking-tight">Start your free trial</h1>
    <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-[15px]"><dt className="text-muted">Length</dt><dd>30 days, ending {date(new Date(Date.now() + 30 * 864e5).toISOString())}</dd>{t && <><dt className="text-muted">Includes</dt><dd>{t.max_products} products, checked {every(t.min_interval_minutes)}, with email alerts</dd></>}<dt className="text-muted">Cost</dt><dd>Nothing. We don&apos;t ask for a card.</dd><dt className="text-muted">Afterwards</dt><dd>Checks stop. You are charged only if you choose a plan{low ? `, from ${money(low.price_cents)} a month including GST` : ""}.</dd></dl>
    <ActionForm action={startTrial} className="mt-6 space-y-4"><label className="flex gap-3 text-[15px]"><input type="checkbox" name="accept" required className="mt-1 size-4 shrink-0 accent-brand" /><span>I accept the current <Link href="/legal/terms" target="_blank" className="font-medium text-brand underline">terms</Link> and <Link href="/legal/privacy" target="_blank" className="font-medium text-brand underline">privacy policy</Link>.</span></label><Submit busy="Starting…" className="w-full">Start free trial</Submit></ActionForm><div className="mt-4"><Notice>We&apos;ll email you 7 days and 1 day before it ends.</Notice></div></>;
}
