import type { Metadata } from "next";
import { Card, PageHead } from "@/components/ui";
import { change, dateTime, money } from "@/lib/format";
import { ExtractionTabs } from "../../_components/nav";
import { doubts, PriceActions } from "../../_components/prices";
import { A, Filters, Out, Pager, Pick, Status } from "../../_components/parts";
import { requireAdmin, rows, type Search } from "../../_lib/admin";
import { PAGE, pageOf, words } from "../../_lib/text";
import { OBSERVATION, type Observation } from "../../_lib/types";
export const metadata: Metadata = { title: "Prices to review" };
export default async function Prices({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), show = q.show === "unverified" ? ["unverified", "probable"] : ["price_changed_unexpectedly"];
  const { data, count } = await rows<Observation>(a.db.from("price_observations").select(OBSERVATION, { count: "exact" }).in("status", show).or("channel.is.null,channel.neq.search").is("reviewed_at", null).not("amount_cents", "is", null).order("observed_at", { ascending: false }).range(PAGE * (page - 1), PAGE * page - 1));
  return <><PageHead title="Prices to review" lead="Customers don't see these as confirmed prices. Open the store page and compare before you decide." /><ExtractionTabs /><Filters><Pick name="show" label="Show" value={q.show} options={[["", "Unusual changes"], ["unverified", "Not enough evidence"]]} /></Filters>
    {data.length ? <ul className="space-y-4">{data.map((o) => { const c = change(o.listing?.current_cents ?? null, o.amount_cents); return <li key={o.id}><Card><div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><h2 className="font-semibold">{o.listing?.product_id ? <A href={`/admin/products/${o.listing.product_id}`}>{o.listing.title ?? "Untitled"}</A> : o.listing?.title ?? "Untitled"}</h2><p className="text-sm text-muted">{dateTime(o.observed_at)}, <Out href={o.source_url}>open at {o.retailer?.name}</Out></p></div><Status v={o.status} /></div>
      <p className="num mt-3 text-xl font-semibold">{money(o.amount_cents)}{o.currency !== "AUD" && ` ${o.currency ?? "currency unknown"}`} <span className="text-base font-normal text-muted">{o.listing?.current_cents ? `instead of ${money(o.listing.current_cents)}${c !== null ? ` (${c > 0 ? "up" : "down"} ${Math.abs(c)}%)` : ""}` : "first price for this page"}</span></p>
      <ul className="mt-2 list-inside list-disc text-[15px]">{doubts(o).map((d, i) => <li key={i}>{d}</li>)}<li>Confidence {o.confidence}%{o.signals.signals?.length ? `, from ${o.signals.signals.map((s) => words(s.source).toLowerCase()).join(" and ")}` : ""}</li></ul>{a.can("operations.write") && <div className="mt-4"><PriceActions o={o} /></div>}</Card></li>; })}</ul> : <p className="rounded-xl border border-dashed border-line bg-card px-5 py-10 text-center text-muted">Nothing to review.</p>}
    <Pager page={page} total={count} params={q} path="/admin/extraction/prices" /></>;
}
