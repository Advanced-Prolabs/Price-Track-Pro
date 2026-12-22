import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { LogTabs } from "../../_components/nav";
import { A, Filters, Pager, Pick, Table } from "../../_components/parts";
import { requireAdmin, rows, type Search } from "../../_lib/admin";
import { PAGE, pageOf, words } from "../../_lib/text";
export const metadata: Metadata = { title: "Data changes" };
interface Change { id: number; at: string; table_name: string; row_id: string | null; operation: string; changes: Record<string, unknown>; actor_id: string | null; db_role: string }
const TABLES = ["profiles", "user_roles", "subscriptions", "trial_records", "subscription_plans", "coupons", "system_settings", "feature_flags", "retailer_access_policies", "retailer_adapters", "business_profile", "legal_documents"], DID: Record<string, string> = { insert: "Added", update: "Changed", delete: "Deleted" };
const show = (v: unknown) => { const t = v === null || v === undefined ? "empty" : typeof v === "object" ? JSON.stringify(v) : String(v); return t.length > 120 ? `${t.slice(0, 120)}…` : t; };
export default async function Changes({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("security.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page); let f = a.db.from("database_changes").select("*", { count: "exact" }); if (q.table) f = f.eq("table_name", q.table); if (q.did) f = f.eq("operation", q.did);
  const { data, count } = await rows<Change>(f.order("id", { ascending: false }).range((page - 1) * PAGE, page * PAGE - 1));
  const by = (c: Change) => c.actor_id ? (a.can("customers.read") ? <A href={`/admin/customers/${c.actor_id}`}>A signed-in person</A> : "A signed-in person") : c.db_role === "service_role" ? "The website's server" : c.db_role === "postgres" ? "The tracker, or someone in Supabase" : words(c.db_role);
  return <><PageHead title="Logs and history" lead="Every change to accounts, plans, settings and stores, whoever or whatever made it. Personal details show as hidden. Kept for 13 months." /><LogTabs system={a.can("system.read")} security />
    <Filters><Pick name="table" label="Table" value={q.table} options={[["", "All"], ...TABLES.map((t): [string, string] => [t, words(t)])]} /><Pick name="did" label="Change" value={q.did} options={[["", "Any"], ["insert", "Added"], ["update", "Changed"], ["delete", "Deleted"]]} /></Filters>
    <Table label="Data changes" head={["When", "What", "Values", "By"]} empty="Nothing recorded yet." min={820}>{data.map((c) => <tr key={c.id}><td className="whitespace-nowrap">{dateTime(c.at)}</td><td>{DID[c.operation] ?? c.operation}: {words(c.table_name)}<span className="block text-sm text-muted [overflow-wrap:anywhere]">{c.row_id}</span></td>
      <td><Values c={c} /></td><td>{by(c)}</td></tr>)}</Table><Pager page={page} total={count} params={q} path="/admin/logs/changes" /></>;
}
function Values({ c }: { c: Change }) {
  const e = Object.entries(c.changes), list = <ul className="space-y-0.5 text-sm [overflow-wrap:anywhere]">{e.map(([k, v]) => <li key={k}><span className="font-medium">{words(k)}:</span> {c.operation === "update" && Array.isArray(v) ? `${show(v[0])} to ${show(v[1])}` : show(v)}</li>)}</ul>;
  return e.length <= 4 ? list : <details><summary className="cursor-pointer text-sm text-brand">{e.length} values</summary>{list}</details>;
}
