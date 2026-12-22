import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { ago, reason } from "@/lib/format";
import { Columns } from "../_components/columns";
import { ExtractionTabs } from "../_components/nav";
import { Bars, Figures, Filters, Panel, Pick, Table } from "../_components/parts";
import { WorkerTable } from "../_components/workers";
import { requireAdmin, type Search } from "../_lib/admin";
import { count, percent, seconds, words } from "../_lib/text";
import type { Extraction } from "../_lib/types";
export const metadata: Metadata = { title: "Extraction intelligence" };
export default async function Intelligence({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const n = [7, 14, 30, 90].includes(Number((await searchParams).days)) ? Number((await searchParams).days) : 14, x = await a.load<Extraction>("admin_extraction_summary", { p_days: n });
  const sum = (k: "read" | "held" | "failed" | "refused") => x.days.reduce((t, d) => t + d[k], 0), read = sum("read"), held = sum("held"), failed = sum("failed"), refused = sum("refused"), all = read + held + failed + refused, day = (d: string) => new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(d));
  return <div className="space-y-6"><PageHead title="Extraction intelligence" lead="How well prices are being read. These figures count finished checks; they don't measure whether each price was right." /><ExtractionTabs /><Filters><Pick name="days" label="Period" value={String(n)} options={[["7", "7 days"], ["14", "14 days"], ["30", "30 days"], ["90", "90 days"]]} /></Filters>
    <Figures items={[{ label: "Checks", value: count(all) }, { label: "Read", value: count(read), note: "Price or stock status found" }, { label: "Held for review", value: count(held), note: `${count(x.held_open)} waiting`, href: "/admin/extraction/prices", warn: x.held_open > 0 }, { label: "Failed", value: count(failed) }, { label: "Refused by store", value: count(refused) }, { label: "Success", value: percent(read + held, all), note: "Read or held" }, { label: "Average time", value: seconds(x.avg_ms) }, { label: "Checks running", value: `${x.queue.running} of ${x.queue.limit}` }, { label: "Waiting now", value: count(x.queue.ready), note: x.queue.oldest_ready_at ? `Oldest due ${ago(x.queue.oldest_ready_at)}` : undefined, href: "/admin/jobs?status=queued" }, { label: "Stores without an adapter", value: count(x.generic_retailers), note: "Read by the generic method", href: "/admin/retailers?show=generic" }, { label: "Stores refusing now", value: count(x.blocked_retailers), href: "/admin/retailers?show=blocked", warn: x.blocked_retailers > 0 }]} />
    <Panel title="Checks each day"><Columns title="Checks each day" series={["Read", "Held for review", "Failed", "Refused by store"]} data={x.days.map((d) => ({ label: day(d.day), values: [d.read, d.held, d.failed, d.refused] }))} /></Panel>
    <div className="grid gap-6 xl:grid-cols-2"><Panel title="Confidence of prices found" note="A price needs at least 60 and two agreeing sources to be confirmed without a person."><Bars items={x.confidence} /></Panel><Panel title="Why checks failed">{x.reasons.length ? <Bars items={x.reasons.map((r) => ({ label: r.reason === "unknown" ? "Not recorded" : words(r.reason), n: r.n }))} /> : <p className="text-muted">No failures in this period.</p>}</Panel></div>
    <Panel title="Methods"><Table label="Methods" head={["Method", "Checks", "Success", "Average time"]} empty="No checks yet." min={420}>{x.methods.map((m) => <tr key={m.method}><td>{{ static: "Page source", browser: "Full browser", api: "Official feed", human: "A person" }[m.method] ?? m.method}</td><td className="num">{count(m.runs)}</td><td className="num">{percent(m.ok ?? 0, m.runs)}</td><td className="num">{seconds(m.avg_ms)}</td></tr>)}</Table></Panel>
    <Panel title="Trackers"><WorkerTable items={x.workers} /></Panel></div>;
}
