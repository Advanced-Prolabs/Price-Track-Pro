import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { date } from "@/lib/format";
import { Figures, Filters, Find, Pager, Pick } from "../_components/parts";
import { ObservationTable } from "../_components/prices";
import { requireAdmin, rows, type Search } from "../_lib/admin";
import { count, PAGE, pageOf } from "../_lib/text";
import { OBSERVATION, type Observation } from "../_lib/types";
export const metadata: Metadata = { title: "Historical data" };
interface H { readings: number; confirmed: number; held: number; rejected: number; first_at: string | null; pages: number; products: number }
const STATES: [string, string][] = [["confirmed", "Confirmed"], ["probable", "Probable"], ["unverified", "Unverified"], ["price_changed_unexpectedly", "Held for review"], ["rejected", "Rejected"], ["product_unavailable", "Unavailable"], ["extraction_failed", "Failed"], ["blocked", "Refused by store"]];
export default async function History({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), term = q.q?.trim();
  // The search is on the store page's title, so the page has to be part of the match.
  let s = a.db.from("price_observations").select(term ? OBSERVATION.replace("listing:product_listings(", "listing:product_listings!inner(") : OBSERVATION, { count: "exact" }); if (term) s = s.ilike("listing.title", `%${term.replace(/[\\%_]/g, "\\$&")}%`); if (STATES.some(([k]) => k === q.status)) s = s.eq("status", q.status!); if (/^[0-9a-f-]{36}$/.test(q.store ?? "")) s = s.eq("retailer_id", q.store!);
  const [h, { data, count: n }, { data: stores }] = await Promise.all([a.load<H>("admin_history_summary"), rows<Observation>(s.order("observed_at", { ascending: false }).range(PAGE * (page - 1), PAGE * page - 1)), rows<{ id: string; name: string }>(a.db.from("retailers").select("id,name").order("name").limit(500))]);
  return <div className="space-y-8"><PageHead title="Historical data" lead="Every reading, kept with its source. Customers see only confirmed prices." /><Figures items={[{ label: "Readings", value: count(h.readings) }, { label: "Confirmed prices", value: count(h.confirmed) }, { label: "Products with history", value: count(h.products), note: `${count(h.pages)} store pages` }, { label: "Records start", value: h.first_at ? date(h.first_at) : "Not yet" }, { label: "Held for review", value: count(h.held), href: "/admin/extraction/prices", warn: h.held > 0 }, { label: "Rejected or withdrawn", value: count(h.rejected) }]} />
    <section><Filters label="Search"><Find label="Product title" value={q.q} /><Pick name="status" label="Result" value={q.status} options={[["", "Any"], ...STATES]} /><Pick name="store" label="Store" value={q.store} options={[["", "Any"], ...stores.map((r): [string, string] => [r.id, r.name])]} /></Filters><ObservationTable items={data} write={a.can("operations.write")} products /><Pager page={page} total={n} params={q} path="/admin/history" /></section></div>;
}
