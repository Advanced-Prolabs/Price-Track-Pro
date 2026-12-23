import Link from "next/link";
import { trackAlternative } from "@/actions/products";
import { ago, ASSISTED, best, DUE, money, stateOf, until } from "@/lib/format";
import type { Alternative } from "@/lib/monitored";
import type { Monitored } from "@/lib/types";
import { RefreshLink } from "./capture-offer";
import { ActionForm, Submit } from "./client";
import { Badge, Change, Price } from "./ui";

/** Each product with every store page it is tracked at: the price now, whether monitoring works, and when it was and will be checked. */
export function ProductList({ items, others }: { items: Monitored[]; others?: Map<string, Alternative[]> }) {
  return <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-card">{items.map((m) => {
    const b = best(m), start = m.monitored_listings.find((x) => x.listing.id === b?.id)?.start_cents ?? null, more = others?.get(m.id) ?? [];
    return <li key={m.id} className="p-5"><div className="flex items-start justify-between gap-4"><div className="min-w-0"><Link href={`/products/${m.id}`} className="font-semibold hover:underline">{m.name}</Link>{m.status === "paused" && <span className="ml-2"><Badge>Paused</Badge></span>}</div>
      <div className="shrink-0 text-right"><Price cents={b?.current_cents ?? null} was={b?.original_cents} className="text-xl font-bold" />{b && <div><Change from={start} to={b.current_cents} /></div>}</div></div>
      <ul className="mt-3 space-y-3">{m.monitored_listings.map(({ listing: l }) => { const s = stateOf(l), next = m.status === "active" && l.next_check_at && !["unavailable", "delayed"].includes(s.state) ? until(l.next_check_at) : null; return <li key={l.id} className="grid gap-x-4 gap-y-1 text-[15px] sm:grid-cols-[minmax(0,1fr)_auto]"><div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"><a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-brand underline">{l.retailer?.name}</a>{l.variant_label && <span className="text-muted">{l.variant_label}</span>}<Badge tone={m.status === "paused" ? "plain" : s.tone}>{m.status === "paused" ? "Not monitored" : s.text}</Badge>{m.monitored_listings.length > 1 && l.current_cents !== null && <span className="num font-medium">{money(l.current_cents)}</span>}</div>
        <p className="num text-sm text-muted sm:text-right">{l.last_checked_at ? `${ASSISTED.includes(s.state) ? "Captured" : "Checked"} ${ago(l.last_checked_at)}` : "Not checked yet"}{next ? `, next ${next}` : ""}</p>{s.detail && m.status === "active" && <p className="text-sm text-muted sm:col-span-2">{s.detail}{DUE.includes(s.state) && <> <RefreshLink url={l.url} first={s.state === "capture"} /></>}{s.state === "unavailable" && <> <Link href="/refresh" className="font-semibold text-brand underline">Capture its price yourself</Link></>}</p>}</li>; })}</ul>
      <Alternatives id={m.id} items={more} /></li>; })}</ul>;
}

/** The same product at stores we can read. The customer decides whether it is the same. */
export const Alternatives = ({ id, items }: { id: string; items: Alternative[] }) => items.length ? <div className="mt-4 rounded-lg bg-paper p-4"><p className="text-[15px] font-medium">Available at a store we can monitor</p><ul className="mt-1 divide-y divide-line/70">{items.map((a) => <li key={a.listing_id} className="flex flex-wrap items-center justify-between gap-3 py-2"><div className="min-w-0"><p className="num">{a.retailer}, {money(a.current_cents)}</p><p className="text-sm text-muted">{a.title}{a.certain ? "" : ". Looks the same. Check the page before you add it."}</p></div><ActionForm action={trackAlternative}><input type="hidden" name="id" value={id} /><input type="hidden" name="url" value={a.url} /><Submit kind="secondary" busy="Adding…">Monitor here too</Submit></ActionForm></li>)}</ul></div> : null;
