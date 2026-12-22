import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { HistoryChart, type Point } from "@/components/history-chart";
import { StatsTable, type Stat } from "@/components/stats";
import { ButtonLink, Card, PageHead } from "@/components/ui";
import { dateTime, money, STOCK } from "@/lib/format";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Price history" };
export default async function ProductHistory({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params; if (!/^[0-9a-f-]{36}$/.test(id)) notFound(); const { db } = await requireUser();
  const [{ data: p }, { data: h }, { data: s }, { data: ls }] = await Promise.all([db.from("products").select("id,name,brand,model").eq("id", id).maybeSingle(), db.rpc("product_history", { p_product: id, p_days: 365 }), db.rpc("product_stats", { p_product: id }), db.from("product_listings").select("id,url,current_cents,stock,last_confirmed_at,retailer:retailers(name)").eq("product_id", id).not("current_cents", "is", null).order("current_cents")]);
  if (!p) notFound();
  return <div className="space-y-6"><PageHead title={p.name} lead={[p.brand, p.model].filter(Boolean).join(" ")}><ButtonLink href="/products/add">Track it yourself</ButtonLink></PageHead><Card><HistoryChart points={(h ?? []) as Point[]} /></Card><Card><h2 className="mb-2 text-lg font-semibold">Stores</h2><ul className="divide-y divide-line/70">{(ls ?? []).map((l) => <li key={l.id} className="num flex justify-between gap-4 py-3"><span><a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-brand underline">{(l.retailer as unknown as { name: string })?.name}</a><span className="block text-sm text-muted">{STOCK[l.stock]}, confirmed {dateTime(l.last_confirmed_at)}</span></span><span className="font-semibold">{money(l.current_cents)}</span></li>)}</ul></Card><StatsTable stats={(s ?? []) as Stat[]} /></div>;
}
