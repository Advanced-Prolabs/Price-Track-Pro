import type { Metadata } from "next";
import { Badge, PageHead } from "@/components/ui";
import { ago } from "@/lib/format";
import { BrowserTabs } from "../../_components/nav";
import { A, Filters, Pager, Pick, Status, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { count, pageOf, TASK } from "../../_lib/text";
import type { Tasks } from "../_parts/types";
export const metadata: Metadata = { title: "Needs a person" };
export default async function Reviews({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), status = q.status === "done" ? "done" : "open", kind = TASK[q.kind ?? ""] ? q.kind! : "", t = await a.load<Tasks>("admin_review_tasks", { p_status: status, p_kind: kind, p_page: page });
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="Pages and stores the automatic reader couldn't settle. Repeats of one problem stay in one row, and a row closes by itself when the price reads correctly again." /><BrowserTabs />
    <section><Filters><Pick name="status" label="Status" value={status} options={[["open", "Waiting"], ["done", "Finished"]]} /><Pick name="kind" label="Problem" value={kind} options={[["", "Any"], ...Object.entries(TASK).map(([k, [l]]): [string, string] => [k, t.counts[k] ? `${l} (${t.counts[k]})` : l])]} /></Filters>
      <Table label="Needs a person" head={["Problem", "Page or store", "Seen", "Status", "With"]} empty={status === "open" ? "Nothing is waiting for a person." : "Nothing finished yet."} min={760}>{t.rows.map((r) => <tr key={r.id}><td><A href={`/admin/browser/reviews/${r.id}`}>{TASK[r.kind]?.[0] ?? r.kind}</A></td><td className="max-w-sm">{r.title ?? r.retailer ?? r.domain}<span className="block text-sm text-muted">{r.title ? r.retailer : r.revision ? `Version ${r.revision}` : ""}{r.watchers ? `, tracked by ${count(r.watchers)}` : ""}</span></td><td>{ago(r.last_seen_at)}<span className="block text-sm text-muted">{count(r.occurrences)} {r.occurrences === 1 ? "time" : "times"}</span></td><td>{r.kind === "adapter_update" && r.status !== "resolved" && r.version_status ? <Status v={r.version_status} /> : <Badge tone={r.status === "open" ? "warn" : r.status === "in_progress" ? "wait" : "plain"}>{{ open: "Waiting", in_progress: "In progress", resolved: "Done", dismissed: "Set aside" }[r.status]}</Badge>}</td><td>{r.mine ? "You" : r.assigned_name ?? ""}</td></tr>)}</Table><Pager page={page} total={t.total} params={q} path="/admin/browser/reviews" /></section></div>;
}
