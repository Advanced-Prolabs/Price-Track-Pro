import type { Metadata } from "next";
import Link from "next/link";
import { Live } from "@/components/track-link";
import { Badge, ButtonLink, Empty, PageHead, Price } from "@/components/ui";
import { ASSISTED, dateTime, DUE, stateOf } from "@/lib/format";
import { monitored } from "@/lib/monitored";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Refresh prices" };
export default async function Refresh() {
  const { db, user, profile } = await requireUser(), all = (await monitored(db, user.id)).filter((m) => m.status === "active").flatMap((m) => m.monitored_listings.map((x) => ({ m, l: x.listing, s: stateOf(x.listing) })));
  // A page that refused our own check waits for its first capture too, unless capture is switched off for that store.
  const refused = new Set((await Promise.all(all.filter((x) => x.s.state === "unavailable").map(async (x) => ((await db.rpc("capture_info", { p_url: x.l.url })).data as { assisted?: boolean } | null)?.assisted ? x.l.id : null))).filter((x) => x !== null));
  const isDue = (x: (typeof all)[number]) => DUE.includes(x.s.state) || refused.has(x.l.id), items = all.filter((x) => ASSISTED.includes(x.s.state) || refused.has(x.l.id)).sort((a, b) => Number(isDue(b)) - Number(isDue(a)) || (a.l.last_confirmed_at ?? "").localeCompare(b.l.last_confirmed_at ?? "")), due = items.filter(isDue).length;
  return <><Live seconds={6} /><PageHead title="Refresh prices" lead={items.length ? `${due ? `${due} ${due === 1 ? "price needs" : "prices need"} a capture. ` : "Nothing needs a capture now. "}Open the product, then press Capture Product in your browser's toolbar.` : undefined}><ButtonLink href="/capture" kind="secondary">Set up the button</ButtonLink></PageHead>
    {items.length ? <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">{items.map((x) => { const { m, l, s } = x, first = s.state === "capture" || refused.has(l.id); return <li key={l.id} className="flex flex-wrap items-center justify-between gap-4 p-5"><div className="min-w-0 flex-1 basis-72"><Link href={`/products/${m.id}`} className="font-semibold hover:underline">{m.name}</Link><p className="mt-1 flex flex-wrap items-center gap-2 text-[15px]">{l.retailer?.name}<Badge tone={s.tone}>{s.text}</Badge></p><p className="mt-1 text-sm text-muted">{l.last_confirmed_at ? `${refused.has(l.id) ? "Last price" : "Captured"} ${dateTime(l.last_confirmed_at, profile.timezone)}` : "Not captured yet"}</p></div><Price cents={l.current_cents} className="text-lg font-semibold" /><ButtonLink href={l.url} target="_blank" rel="noopener noreferrer nofollow" kind={isDue(x) ? "primary" : "secondary"}>{first ? "Open product" : "Refresh Product"}</ButtonLink></li>; })}</ul>
      : <Empty title="Nothing to refresh" action={<ButtonLink href="/products/add">Add a product</ButtonLink>}>Products from stores that we can&apos;t check by ourselves appear here, so you can capture their prices.</Empty>}</>;
}
