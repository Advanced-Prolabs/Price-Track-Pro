import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { dateTime, money } from "@/lib/format";
import { BrowserTabs } from "../../_components/nav";
import { A, Filters, Pager, Pick, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { PAGE, pageOf } from "../../_lib/text";
import type { Diagnoses, StoreRow } from "../_parts/types";
import { Outcome, Start, State } from "./_parts";
export const metadata: Metadata = { title: "Look inside a page" };
export default async function DiagnoseList({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), store = /^[0-9a-f-]{36}$/.test(q.store ?? "") ? q.store! : null;
  const [d, stores] = await Promise.all([a.load<Diagnoses>("admin_diagnoses", { p_retailer: store, p_page: page }), a.load<StoreRow[]>("admin_store_intelligence")]);
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="Look inside one visit: what the page asked for, what went wrong, where its price comes from, and how our browser differs from yours. Deleted after 30 days." /><BrowserTabs /><State v={d.state} />
    {a.can("operations.write") && <Start label="Look inside a page" />}
    <section><Filters><Pick name="store" label="Store" value={store ?? ""} options={[["", "All"], ...stores.map((s): [string, string] => [s.id, s.name])]} /></Filters>
      <Table label="Pages looked at" head={["Page", "Store", "Result", "Price seen", "Window", "When"]} empty="No page has been looked at yet." min={820}>{d.rows.map((r) => <tr key={r.id}><td className="max-w-sm [overflow-wrap:anywhere]"><A href={`/admin/browser/diagnose/${r.id}`}>{r.title ?? r.result?.name ?? new URL(r.url).pathname}</A>{r.compared && <span className="block text-sm text-muted">With your browser beside it</span>}</td><td>{r.retailer}</td><td><Outcome d={r} /></td><td className="num">{r.result?.cents ? money(r.result.cents) : "None"}</td><td>{r.visible ? "Visible" : "Hidden"}</td><td>{dateTime(r.created_at)}</td></tr>)}</Table>
      <Pager page={page} total={Math.ceil(d.total * (PAGE / 25))} params={q} path="/admin/browser/diagnose" /></section></div>;
}
