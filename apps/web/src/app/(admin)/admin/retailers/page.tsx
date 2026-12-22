import type { Metadata } from "next";
import { Badge, PageHead } from "@/components/ui";
import { ago, every, reason } from "@/lib/format";
import { A, Filters, Find, Pick, Status, Table } from "../_components/parts";
import { requireAdmin, type Search } from "../_lib/admin";
import { count, percent } from "../_lib/text";
import type { Retailer } from "../_lib/types";
export const metadata: Metadata = { title: "Retailers" };
export default async function Retailers({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams; const list = await a.load<Retailer[]>("admin_retailers", { p_query: q.q ?? "", p_filter: q.show ?? "" });
  return <><PageHead title="Retailers" lead="Which stores may be checked, how often, and how well it is working." /><Filters label="Search"><Find label="Name or website" value={q.q} /><Pick name="show" label="Show" value={q.show} options={[["", "All stores"], ["unreviewed", "Rules not reviewed"], ["generic", "No dedicated adapter"], ["blocked", "Refusing checks now"], ["off", "Switched off"]]} /></Filters>
    <Table label="Retailers" head={["Store", "Access", "Method", "Success, 30 days", "Last success", "Last problem", "Pages", "Checked"]} empty="No stores match." min={1060}>{list.map((r) => <tr key={r.id}><td><A href={`/admin/retailers/${r.id}`}>{r.name}</A><span className="block text-sm text-muted">{r.domains?.join(", ")}</span></td><td><div className="flex flex-wrap gap-1"><Status v={r.policy.access} />{!r.adapter.enabled && <Badge tone="bad">Adapter off</Badge>}{r.policy.blocked_until && Date.parse(r.policy.blocked_until) > Date.now() && <Badge tone="bad">Refusing checks</Badge>}</div></td><td>{r.adapter.adapter_id === "generic" ? "Generic" : "Dedicated"}{r.adapter.version && <span className="block text-sm text-muted">Version {r.adapter.version}</span>}</td><td className="num">{percent(r.ok, r.runs)}<span className="block text-sm text-muted">{count(r.runs)} checks</span></td><td>{r.adapter.last_success_at ? ago(r.adapter.last_success_at) : "Never"}</td><td>{r.adapter.last_failure_at ? <>{ago(r.adapter.last_failure_at)}<span className="block text-sm text-muted">{reason(r.adapter.last_failure_reason)}</span></> : "None"}</td><td className="num">{count(r.listings)}</td><td>{every(r.policy.min_interval_minutes)} at most</td></tr>)}</Table>{list.length === 200 && <p className="mt-3 text-sm text-muted">Showing the first 200. Search to narrow the list.</p>}</>;
}
