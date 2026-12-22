import type { Metadata } from "next";
import Link from "next/link";
import { ProductTable } from "@/components/product-row";
import { ButtonLink, Card, Change, Empty, PageHead } from "@/components/ui";
import { ago, best, health, money } from "@/lib/format";
import { requireUser } from "@/lib/session";
import { MONITORED, type Monitored } from "@/lib/types";
export const metadata: Metadata = { title: "Dashboard" };
export default async function Dashboard() {
  const { db, user } = await requireUser();
  const [{ data }, { data: alerts }] = await Promise.all([db.from("monitored_products").select(`${MONITORED},monitoring_rules(*)`).eq("user_id", user.id).order("created_at", { ascending: false }).returns<Monitored[]>(), db.from("notification_events").select("id,title,body,link,created_at").eq("user_id", user.id).eq("category", "price_alert").order("created_at", { ascending: false }).limit(5)]);
  const items = data ?? [], links = items.flatMap((m) => m.monitored_listings);
  if (!items.length) return <><PageHead title="Dashboard" /><Empty title="Track your first product" action={<ButtonLink href="/products/add">Add a product</ButtonLink>}>Copy the link of a product page from an Australian store. We&apos;ll show you the price we find before you start.</Empty></>;
  const dir = (s: number) => links.filter((l) => l.start_cents && l.listing.current_cents && Math.sign(l.listing.current_cents - l.start_cents) === s).length;
  const target = items.filter((m) => { const b = best(m)?.current_cents; return b && m.monitoring_rules?.some((r) => r.type === "price_below" && r.threshold_cents && b < r.threshold_cents); }).length;
  const problems = links.filter((l) => health(l.listing).tone === "warn");
  const recent = links.map((l) => l.listing).filter((l) => l.price_changed_at && l.previous_cents).sort((a, b) => b.price_changed_at!.localeCompare(a.price_changed_at!)).slice(0, 5);
  const checked = links.length - problems.length;
  return <><PageHead title="Dashboard" lead={`${items.length} ${items.length === 1 ? "product" : "products"} at ${links.length} store ${links.length === 1 ? "page" : "pages"}. ${checked} of ${links.length} read without problems at the last check.`}><ButtonLink href="/products/add">Add product</ButtonLink></PageHead>
    <dl className="mb-6 grid grid-cols-2 overflow-hidden rounded-xl border border-line bg-line gap-px sm:grid-cols-4">{([["Prices down", dir(-1), "since you started"], ["Prices up", dir(1), "since you started"], ["At your target", target, "below your price"], ["Need attention", problems.length, "last check had a problem"]] as const).map(([k, v, h]) => <div key={k} className="bg-card p-5"><dt className="text-[15px] font-medium">{k}</dt><dd className="num mt-1 text-3xl font-bold">{v}</dd><dd className="text-sm text-muted">{h}</dd></div>)}</dl>
    <div className="mb-6 grid gap-6 xl:grid-cols-2"><Card><h2 className="text-lg font-semibold">Latest price changes</h2>{recent.length ? <ul className="mt-2 divide-y divide-line/70">{recent.map((l) => <li key={l.id} className="flex items-center justify-between gap-4 py-3"><div className="min-w-0"><p className="truncate font-medium">{l.title}</p><p className="num text-sm text-muted">{l.retailer?.name}, {money(l.previous_cents)} to {money(l.current_cents)}, {ago(l.price_changed_at)}</p></div><Change from={l.previous_cents} to={l.current_cents} /></li>)}</ul> : <p className="mt-2 text-muted">No price has changed yet. Changes appear here after a check confirms them.</p>}</Card>
      <Card><h2 className="text-lg font-semibold">Recent alerts</h2>{alerts?.length ? <ul className="mt-2 divide-y divide-line/70">{alerts.map((a) => <li key={a.id} className="py-3"><Link href={a.link ?? "/notifications"} className="font-medium hover:underline">{a.title}</Link><p className="text-sm text-muted">{a.body} {ago(a.created_at)}</p></li>)}</ul> : <p className="mt-2 text-muted">No alerts yet. Add an alert to a product to hear when its price moves.</p>}</Card></div>
    <h2 className="mb-3 text-lg font-semibold">Your products</h2><ProductTable items={items.slice(0, 10)} />{items.length > 10 && <Link href="/products" className="mt-3 inline-block font-medium text-brand underline">See all {items.length} products</Link>}</>;
}
