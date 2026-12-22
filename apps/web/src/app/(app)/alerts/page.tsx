import type { Metadata } from "next";
import Link from "next/link";
import { Badge, ButtonLink, Empty, PageHead } from "@/components/ui";
import { date, ruleText } from "@/lib/format";
import { requireUser } from "@/lib/session";
import type { Rule } from "@/lib/types";
export const metadata: Metadata = { title: "Alerts" };
type Row = Rule & { monitored: { id: string; name: string; user_id: string }; listing: { retailer: { name: string } | null } | null };
export default async function Alerts() {
  const { db, user } = await requireUser(); const { data } = await db.from("monitoring_rules").select("*,monitored:monitored_products!inner(id,name,user_id),listing:product_listings(retailer:retailers(name))").eq("monitored.user_id", user.id).order("created_at", { ascending: false }).returns<Row[]>();
  return <><PageHead title="Alerts" lead="What you asked us to watch for. An alert is sent once, then waits until the price moves away and back." />{data?.length ? <ul className="divide-y divide-line/70 rounded-xl border border-line bg-card">{data.map((r) => <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"><div><p className="font-semibold">{ruleText(r, r.listing?.retailer?.name)}</p><p className="text-sm text-muted"><Link href={`/products/${r.monitored.id}`} className="underline">{r.monitored.name}</Link>{r.last_triggered_at ? `, last sent ${date(r.last_triggered_at)}` : ", not sent yet"}</p></div><Badge tone={r.status === "active" ? "ok" : "plain"}>{r.status === "active" ? "On" : r.status === "paused" ? "Paused" : "Off for now"}</Badge></li>)}</ul> : <Empty title="No alerts yet" action={<ButtonLink href="/products">Go to my products</ButtonLink>}>Open a product to set the price or percentage you want to hear about.</Empty>}</>;
}
