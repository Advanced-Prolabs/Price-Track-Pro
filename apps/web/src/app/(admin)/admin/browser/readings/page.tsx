import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { BrowserTabs } from "../../_components/nav";
import { Filters, Pager, Pick } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { PAGE, pageOf } from "../../_lib/text";
import { ReadingCard } from "../_parts/parts";
import type { Reading, StoreRow } from "../_parts/types";
export const metadata: Metadata = { title: "Diagnostics" };
export default async function Readings({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), store = /^[0-9a-f-]{36}$/.test(q.store ?? "") ? q.store! : null;
  const [d, stores] = await Promise.all([a.load<{ total: number; rows: Reading[] }>("admin_browser_diagnostics", { p_retailer: store, p_page: page }), a.load<StoreRow[]>("admin_store_intelligence")]);
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="Readings that were not confirmed in the last 30 days, with every amount that was found and why none was trusted." /><BrowserTabs />
    <section><Filters><Pick name="store" label="Store" value={store ?? ""} options={[["", "All"], ...stores.map((s): [string, string] => [s.id, s.name])]} /></Filters>{d.rows.length ? <ul className="space-y-3">{d.rows.map((r) => <ReadingCard key={r.id} r={r} name />)}</ul> : <p className="rounded-xl border border-dashed border-line bg-card px-5 py-8 text-center text-muted">Every recent reading was confirmed.</p>}
      <Pager page={page} total={Math.ceil(d.total * (PAGE / 25))} params={q} path="/admin/browser/readings" /></section></div>;
}
