import type { Metadata } from "next";
import Link from "next/link";
import { ButtonLink, Card, Empty, PageHead } from "@/components/ui";
import { ago, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import { MONITORED, type Monitored } from "@/lib/types";
export const metadata: Metadata = { title: "Price comparisons" };
export default async function Compare() {
  const { db, user } = await requireUser(); const { data } = await db.from("monitored_products").select(MONITORED).eq("user_id", user.id).order("name").returns<Monitored[]>();
  const items = (data ?? []).map((m) => ({ m, ls: m.monitored_listings.map((x) => x.listing).filter((l) => l.current_cents).sort((a, b) => a.current_cents! - b.current_cents!) })).filter((x) => x.ls.length > 1);
  return <><PageHead title="Price comparisons" lead="Products you track at more than one store, cheapest first." />{items.length ? <div className="grid gap-5 xl:grid-cols-2">{items.map(({ m, ls }) => { const max = ls.at(-1)!.current_cents!, gap = max - ls[0]!.current_cents!; return <Card key={m.id}><div className="flex items-baseline justify-between gap-4"><h2 className="text-lg font-semibold"><Link href={`/products/${m.id}`} className="hover:underline">{m.name}</Link></h2>{gap > 0 && <p className="num shrink-0 text-sm text-muted">{money(gap)} difference</p>}</div><ul className="mt-4 space-y-3">{ls.map((l) => <li key={l.id}><div className="num flex justify-between gap-3 text-[15px]"><span>{l.retailer?.name}{l.stock === "out_of_stock" ? " (out of stock)" : ""}</span><span className="font-semibold">{money(l.current_cents)}</span></div><div className="mt-1 h-2.5" title={`${l.retailer?.name}: ${money(l.current_cents)}`}><div className="h-full rounded-r bg-[#257de0]" style={{ width: `${(l.current_cents! / max) * 100}%` }} /></div><p className="mt-0.5 text-sm text-muted">Confirmed {ago(l.last_confirmed_at)}</p></li>)}</ul></Card>; })}</div> : <Empty title="Nothing to compare yet" action={<ButtonLink href="/products">Go to my products</ButtonLink>}>Open a product and add a second store to compare prices.</Empty>}</>;
}
