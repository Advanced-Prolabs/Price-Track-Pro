import type { Metadata } from "next";
import Link from "next/link";
import { Live } from "@/components/track-link";
import { Badge, ButtonLink, Empty, PageHead, Price } from "@/components/ui";
import { ASSISTED, dateTime, DUE, stateOf } from "@/lib/format";
import { monitored } from "@/lib/monitored";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Refresh prices" };
export default async function Refresh() {
  const { db, user, profile } = await requireUser(), items = (await monitored(db, user.id)).filter((m) => m.status === "active").flatMap((m) => m.monitored_listings.map((x) => ({ m, l: x.listing, s: stateOf(x.listing) }))).filter((x) => ASSISTED.includes(x.s.state)).sort((a, b) => Number(DUE.includes(b.s.state)) - Number(DUE.includes(a.s.state)) || (a.l.last_confirmed_at ?? "").localeCompare(b.l.last_confirmed_at ?? "")), due = items.filter((x) => DUE.includes(x.s.state)).length;
  return <><Live seconds={6} /><PageHead title="Refresh prices" lead={items.length ? `${due ? `${due} ${due === 1 ? "price needs" : "prices need"} a refresh. ` : "Nothing needs a refresh. "}Open the product, then press Capture Product in your browser's toolbar.` : undefined}><ButtonLink href="/capture" kind="secondary">Set up the button</ButtonLink></PageHead>
    {items.length ? <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">{items.map(({ m, l, s }) => <li key={l.id} className="flex flex-wrap items-center justify-between gap-4 p-5"><div className="min-w-0 flex-1 basis-72"><Link href={`/products/${m.id}`} className="font-semibold hover:underline">{m.name}</Link><p className="mt-1 flex flex-wrap items-center gap-2 text-[15px]">{l.retailer?.name}<Badge tone={s.tone}>{s.text}</Badge></p><p className="mt-1 text-sm text-muted">{l.last_confirmed_at ? `Captured ${dateTime(l.last_confirmed_at, profile.timezone)}` : "Not captured yet"}</p></div><Price cents={l.current_cents} className="text-lg font-semibold" /><ButtonLink href={l.url} target="_blank" rel="noopener noreferrer nofollow" kind={DUE.includes(s.state) ? "primary" : "secondary"}>{s.state === "capture" ? "Open product" : "Refresh Product"}</ButtonLink></li>)}</ul>
      : <Empty title="Nothing to refresh" action={<ButtonLink href="/products/add">Add a product</ButtonLink>}>Products from stores that we can&apos;t check by ourselves appear here, so you can capture their prices.</Empty>}</>;
}
