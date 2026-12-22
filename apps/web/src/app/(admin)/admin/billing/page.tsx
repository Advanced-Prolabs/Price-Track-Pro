import type { Metadata } from "next";
import { Field, Button, Notice, PageHead } from "@/components/ui";
import { date, dateTime, money } from "@/lib/format";
import { providerHealth } from "@/lib/billing/admin";
import { Columns } from "../_components/columns";
import { InvoiceTable } from "../_components/money";
import { A, Figures, Filters, Find, H2, Pager, Panel, Pick, Status, Table } from "../_components/parts";
import { requireAdmin, rows, type Search } from "../_lib/admin";
import { count, PAGE, pageOf, today, words } from "../_lib/text";
import type { Commercial, Invoice } from "../_lib/types";
export const metadata: Metadata = { title: "Billing" };
const STATES = ["paid", "open", "partially_refunded", "refunded", "uncollectible", "void", "draft"];
export default async function Billing({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("billing.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page);
  let s = a.db.from("invoices").select("*", { count: "exact" }); if (STATES.includes(q.status ?? "")) s = s.eq("status", q.status!); if (q.q?.trim()) s = s.ilike("number", `%${q.q.trim().replace(/[\\%_]/g, "\\$&")}%`);
  const [c, inv, ev, provider] = await Promise.all([a.load<Commercial>("admin_commercial_summary"), rows<Invoice>(s.order("issued_at", { ascending: false }).range(PAGE * (page - 1), PAGE * page - 1)), rows<{ id: string; event_type: string; received_at: string; processed_at: string | null; error: string | null }>(a.db.from("payment_events").select("id,event_type,received_at,processed_at,error").order("received_at", { ascending: false }).limit(15)), providerHealth()]);
  const m = c.months, now = m.at(-1)!;
  return <div className="space-y-8"><PageHead title="Billing" lead="All amounts are Australian dollars and include GST." />{!provider.ok && <Notice tone="warn">{provider.message}</Notice>}
    <Figures items={[{ label: "Monthly recurring revenue", value: money(c.mrr_cents), note: "What active subscribers agreed to pay, before coupons" }, { label: "Invoiced this month", value: money(now.total_cents), note: `${money(now.gst_cents)} GST` }, { label: "Refunded, 12 months", value: money(m.reduce((n, x) => n + x.refunded_cents, 0)) }, { label: "Payment overdue", value: count(c.past_due), warn: c.past_due > 0 }]} />
    <Panel title="Paid invoices by month" note="By the month each invoice was paid. A later refund is taken from the month of its invoice."><Columns title="Paid invoices less refunds, by month" unit="money" series={["Received after refunds"]} data={m.map((x) => ({ label: new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", month: "short", year: "numeric" }).format(new Date(`${x.month}-01`)), tick: new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", month: "short" }).format(new Date(`${x.month}-01`)), values: [x.total_cents - x.refunded_cents] }))} /></Panel>
    <section><H2>Failed and unpaid</H2><Table label="Failed payments" head={["Invoice", "Customer", "Status", "Amount", "Issued"]} empty="No failed payments.">{c.failed_payments.map((i) => <tr key={i.id}><td>{i.number ?? "No number"}</td><td>{i.user_id && a.can("customers.read") ? <A href={`/admin/customers/${i.user_id}`}>Open account</A> : "Deleted"}</td><td><Status v={i.status} /></td><td className="num">{money(i.total_cents)}</td><td>{date(i.issued_at)}</td></tr>)}</Table></section>
    <section><H2>Invoices</H2><Filters><Find label="Invoice number" value={q.q} /><Pick name="status" label="Status" value={q.status} options={[["", "Any"], ...STATES.map((x): [string, string] => [x, words(x)])]} /></Filters><InvoiceTable items={inv.data} write={a.can("billing.write")} customers={a.can("customers.read")} /><Pager page={page} total={inv.count} params={q} path="/admin/billing" /></section>
    <Panel title="Export for your accountant" note="A CSV file of invoices with GST and refunds. It holds account ids, not names or addresses, and the export is recorded."><form action="/admin/billing/export" className="flex flex-wrap items-end gap-3"><Field label="From"><input className="field" type="date" name="from" defaultValue={`${today().slice(0, 8)}01`} required /></Field><Field label="To"><input className="field" type="date" name="to" defaultValue={today()} required /></Field><Button kind="secondary">Download CSV</Button></form></Panel>
    <section><H2>Latest payment notices</H2><Table label="Payment notices" head={["Notice", "Received", "Result"]} empty="The payment provider hasn't sent anything yet.">{ev.data.map((e) => <tr key={e.id}><td>{e.event_type}</td><td>{dateTime(e.received_at)}</td><td>{e.error ? <span className="text-up">{e.error}</span> : e.processed_at ? "Processed" : "Waiting"}</td></tr>)}</Table></section></div>;
}
