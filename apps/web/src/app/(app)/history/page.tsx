import type { Metadata } from "next";
import Link from "next/link";
import { Button, Empty, PageHead } from "@/components/ui";
import { ago, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Historical prices" };
interface Hit { id: string; name: string; brand: string | null; model: string | null; retailers: number; best_cents: number | null; last_at: string }
export default async function History({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const q = ((await searchParams).q ?? "").slice(0, 100), { db } = await requireUser(); const hits = q.trim().length > 1 ? ((await db.rpc("search_products", { q })).data as Hit[] | null) ?? [] : null;
  return <><PageHead title="Historical prices" lead="Search every product our customers track, even if you don't track it yourself." /><form className="mb-6 flex max-w-xl gap-2" role="search"><label className="flex-1"><span className="sr-only">Product name or model</span><input className="field" type="search" name="q" defaultValue={q} placeholder="Name or model number" required minLength={2} /></label><Button>Search</Button></form>{hits === null ? null : hits.length ? <ul className="divide-y divide-line/70 rounded-xl border border-line bg-card">{hits.map((h) => <li key={h.id}><Link href={`/history/${h.id}`} className="flex items-center justify-between gap-4 px-5 py-4 hover:bg-brand-tint"><span><span className="font-semibold">{h.name}</span><span className="block text-sm text-muted">{h.retailers} {h.retailers === 1 ? "store" : "stores"}, last confirmed {ago(h.last_at)}</span></span><span className="num shrink-0 font-semibold">{h.best_cents ? money(h.best_cents) : "Out of stock"}</span></Link></li>)}</ul> : <Empty title={`No records for “${q}”`}>Nobody tracks it yet. Add its link to start its history.</Empty>}</>;
}
