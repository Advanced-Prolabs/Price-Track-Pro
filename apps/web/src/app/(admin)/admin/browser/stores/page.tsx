import type { Metadata } from "next";
import { studyStore } from "@/actions/browser";
import { Field, PageHead } from "@/components/ui";
import { ago } from "@/lib/format";
import { Act } from "../../_components/form";
import { BrowserTabs } from "../../_components/nav";
import { A, Filters, Pick, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { count, percent, seconds, SUPPORT } from "../../_lib/text";
import { Health, Support } from "../_parts/parts";
import type { StoreRow } from "../_parts/types";
export const metadata: Metadata = { title: "Store intelligence" };
export default async function Stores({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, all = await a.load<StoreRow[]>("admin_store_intelligence"), show = q.show && SUPPORT[q.show] ? all.filter((s) => s.support === q.show) : all;
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="How well each store is read, over the last 30 days." /><BrowserTabs />
    {a.can("operations.write") && <Act open="Study a store" title="Opens one product page and suggests how to read that store. Nothing is used until it has been tested on other products and approved." action={studyStore} label="Study it"><Field label="Address of one product page"><input className="field" type="url" name="url" required placeholder="https://www.store.com.au/products/…" /></Field></Act>}
    <section><Filters><Pick name="show" label="Stores" value={q.show} options={[["", "All"], ...Object.entries(SUPPORT).map(([k, [, l]]): [string, string] => [k, l])]} /></Filters>
      <Table label="Stores" head={["Store", "Result", "Rules", "Checks", "Confirmed", "Confidence", "Time", "Last read"]} empty="No stores match." min={920}>{show.map((s) => <tr key={s.id}><td><A href={`/admin/browser/stores/${s.id}`}>{s.name}</A><span className="block text-sm text-muted">{count(s.listings)} {s.listings === 1 ? "page" : "pages"}{s.open_tasks ? `, ${s.open_tasks} waiting for a person` : ""}</span></td><td><Support v={s.support} /></td><td>{s.active_revision ? <>Version {s.active_revision} <Health v={s.health} /></> : s.pending_versions ? "Suggestion waiting" : "Built-in only"}</td><td className="num">{count(s.runs)}</td><td className="num">{percent(s.confirmed, s.runs)}</td><td className="num">{s.avg_confidence ?? "None yet"}</td><td className="num">{seconds(s.avg_ms)}</td><td>{s.last_success_at ? ago(s.last_success_at) : "Never"}</td></tr>)}</Table></section></div>;
}
