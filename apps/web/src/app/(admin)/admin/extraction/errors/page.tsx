import type { Metadata } from "next";
import { retryFailed, retryJob } from "@/actions/admin";
import { Badge, PageHead } from "@/components/ui";
import { ago, dateTime, reason } from "@/lib/format";
import { Act } from "../../_components/form";
import { ExtractionTabs } from "../../_components/nav";
import { A, Bars, Figures, Filters, H2, Out, Pager, Panel, Pick, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { count, pageOf, words } from "../../_lib/text";
import type { PriceErrors } from "../../_lib/types";
export const metadata: Metadata = { title: "Retrieval errors" };
const label = (r: string) => r === "unknown" ? "Not recorded" : words(r);
export default async function Errors({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page), days = [1, 7, 30, 60].includes(Number(q.days)) ? Number(q.days) : 7, store = /^[0-9a-f-]{36}$/.test(q.store ?? "") ? q.store! : null, write = a.can("operations.write");
  const e = await a.load<PriceErrors>("admin_price_errors", { p_days: days, p_retailer: store, p_reason: q.reason ?? "", p_page: page });
  return <div className="space-y-6"><PageHead title="Extraction intelligence" lead="Checks that gave up without a price, and why." /><ExtractionTabs />
    <Filters><Pick name="days" label="Period" value={String(days)} options={[["1", "24 hours"], ["7", "7 days"], ["30", "30 days"], ["60", "60 days"]]} /><Pick name="store" label="Store" value={store ?? ""} options={[["", "All"], ...e.by_store.map((s): [string, string] => [s.id, s.name])]} /><Pick name="reason" label="Cause" value={q.reason} options={[["", "Any"], ...e.by_reason.map((r): [string, string] => [r.reason, label(r.reason)])]} /></Filters>
    <Figures items={[{ label: "Failed checks", value: count(e.total) }, { label: "Pages affected", value: count(e.pages) }, { label: "Still without a price", value: count(e.still_failing), note: "Not read since the failure", warn: e.still_failing > 0 }]} />
    <div className="grid gap-6 xl:grid-cols-2"><Panel title="By cause">{e.by_reason.length ? <Bars items={e.by_reason.map((r) => ({ label: label(r.reason), n: r.n }))} /> : <p className="text-muted">No failures in this period.</p>}</Panel>
      <section className="min-w-0"><H2>By store</H2><Table label="Failures by store" head={["Store", "Failed", "Pages", "Main cause", "Latest"]} empty="No failures in this period." min={460}>{e.by_store.map((s) => <tr key={s.id}><td><A href={`/admin/retailers/${s.id}`}>{s.name}</A></td><td className="num">{count(s.n)}</td><td className="num">{count(s.pages)}</td><td>{label(s.main_reason)}</td><td>{ago(s.last_at)}</td></tr>)}</Table></section></div>
    <section><H2>Failed checks</H2>{write && e.total > 0 && <div className="mb-3"><Act open={store ? "Check this store's failures again" : "Check all failures again"} title="Queues a new check for each page that failed lately. Stores that refuse checks are left alone." action={retryFailed} label="Queue checks" hidden={store ? { retailer: store } : {}} /></div>}
      <Table label="Failed checks" head={["Page", "Cause", "When", ...(write ? [""] : [])]} empty="No failed checks match." min={760}>{e.rows.map((r) => <tr key={r.id}><td className="max-w-md"><A href={`/admin/jobs/${r.id}`}>{r.title ?? (r.kind === "preview" ? "New link check" : "Untitled page")}</A><span className="block text-sm text-muted">{r.retailer ?? "Unknown store"}{r.watchers ? `, tracked by ${count(r.watchers)}` : ""}</span>{r.url && <span className="block text-sm"><Out href={r.url}>Open the page</Out></span>}</td>
        <td>{label(r.reason)}{r.http_status ? `, HTTP ${r.http_status}` : ""} {r.recovered && <Badge tone="ok">Read since</Badge>}<span className="block max-w-sm text-sm text-muted">{reason(r.reason)}</span></td><td>{dateTime(r.finished_at)}<span className="block text-sm text-muted">{r.attempts} {r.attempts === 1 ? "try" : "tries"}</span></td>{write && <td>{r.listing_id && !r.recovered && <Act open="Check again" action={retryJob} label="Queue check" hidden={{ id: r.id }} />}</td>}</tr>)}</Table>
      <Pager page={page} total={e.total} params={q} path="/admin/extraction/errors" /></section></div>;
}
