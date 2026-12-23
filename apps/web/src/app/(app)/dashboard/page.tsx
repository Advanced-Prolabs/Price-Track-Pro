import type { Metadata } from "next";
import Link from "next/link";
import { ProductList } from "@/components/product-row";
import { Live, TrackLink } from "@/components/track-link";
import { ButtonLink, Card, Change, Empty, Notice, PageHead } from "@/components/ui";
import { ago, best, money, stateOf } from "@/lib/format";
import { alternatives, monitored } from "@/lib/monitored";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Dashboard" };
export default async function Dashboard() {
  const { db, user, entitlement: e } = await requireUser(), since = new Date(Date.now() - 10 * 60_000).toISOString();
  const [items, { data: alerts }, { data: opening }] = await Promise.all([monitored(db, user.id, ",monitoring_rules(*)"), db.from("notification_events").select("id,title,body,link,created_at").eq("user_id", user.id).eq("category", "price_alert").order("created_at", { ascending: false }).limit(5),
    db.from("url_previews").select("id,url").eq("user_id", user.id).eq("status", "pending").eq("track", true).gt("created_at", since).order("created_at")]);
  const links = items.flatMap((m) => m.monitored_listings.map((l) => ({ ...l, on: m.status === "active" }))), shown = items.slice(0, 25);
  const count = (...s: string[]) => links.filter((l) => l.on && s.includes(stateOf(l.listing).state)).length, dir = (s: number) => links.filter((l) => l.start_cents && l.listing.current_cents && Math.sign(l.listing.current_cents - l.start_cents) === s).length;
  const target = items.filter((m) => { const b = best(m)?.current_cents; return b && m.monitoring_rules?.some((r) => r.type === "price_below" && r.threshold_cents && b < r.threshold_cents); }).length;
  const recent = links.map((l) => l.listing).filter((l) => l.price_changed_at && l.previous_cents).sort((a, b) => b.price_changed_at!.localeCompare(a.price_changed_at!)).slice(0, 5);
  const stuck = shown.filter((m) => m.status === "active" && m.monitored_listings.every((l) => ["unavailable", "gone"].includes(stateOf(l.listing).state))).slice(0, 5), others = new Map(await Promise.all(stuck.map(async (m) => [m.id, await alternatives(db, m.id)] as const)));
  const late = count("delayed") > 0 && count("active") === 0, waiting = count("pending"), closed = count("unavailable"), trouble = count("trouble", "gone", "delayed");
  const lead = !links.length ? "Paste a product link to start." : [`${count("active")} of ${links.filter((l) => l.on).length} store pages monitored now`, waiting && `${waiting} waiting for a confirmed price`, closed && `${closed} unavailable`, trouble && `${trouble} with a problem`].filter(Boolean).join(", ") + ".";
  return <><Live seconds={opening?.length ? 4 : 15} /><PageHead title="Dashboard" lead={lead} />
    <div className="mb-6">{e ? <TrackLink compact={items.length > 0} /> : <Empty title="Choose a plan first" action={<ButtonLink href="/welcome">See your options</ButtonLink>}>Price checks need an active trial or plan.</Empty>}</div>
    {late && <div className="mb-6"><Notice tone="warn">Price checks are running late. The prices below are the last ones we confirmed.</Notice></div>}
    {opening?.map((o) => <div key={o.id} className="mb-3"><Notice>Opening {new URL(o.url).hostname.replace(/^www\./, "")} now.</Notice></div>)}
    {items.length > 0 && <><h2 className="mb-3 text-lg font-semibold">Your products</h2><ProductList items={shown} others={others} />{items.length > shown.length && <Link href="/products" className="mt-3 inline-block font-medium text-brand underline">See all {items.length} products</Link>}
      <dl className="my-6 grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line">{([["Prices down", dir(-1)], ["Prices up", dir(1)], ["At your target", target]] as const).map(([k, v]) => <div key={k} className="bg-card p-4 sm:p-5"><dt className="text-[15px] font-medium">{k}</dt><dd className="num mt-1 text-2xl font-bold sm:text-3xl">{v}</dd></div>)}</dl>
      <div className="grid gap-6 xl:grid-cols-2"><Card className="min-w-0"><h2 className="text-lg font-semibold">Latest price changes</h2>{recent.length ? <ul className="mt-2 divide-y divide-line/70">{recent.map((l) => <li key={l.id} className="flex items-center justify-between gap-4 py-3"><div className="min-w-0"><p className="truncate font-medium">{l.title}</p><p className="num text-sm text-muted">{l.retailer?.name}, {money(l.previous_cents)} to {money(l.current_cents)}, {ago(l.price_changed_at)}</p></div><Change from={l.previous_cents} to={l.current_cents} /></li>)}</ul> : <p className="mt-2 text-muted">No price has changed yet. Changes appear here after a check confirms them.</p>}</Card>
        <Card className="min-w-0"><h2 className="text-lg font-semibold">Recent alerts</h2>{alerts?.length ? <ul className="mt-2 divide-y divide-line/70">{alerts.map((a) => <li key={a.id} className="py-3"><Link href={a.link ?? "/notifications"} className="font-medium hover:underline">{a.title}</Link><p className="text-sm text-muted">{a.body} {ago(a.created_at)}</p></li>)}</ul> : <p className="mt-2 text-muted">No alerts yet. Add an alert to a product to hear when its price moves.</p>}</Card></div></>}</>;
}
