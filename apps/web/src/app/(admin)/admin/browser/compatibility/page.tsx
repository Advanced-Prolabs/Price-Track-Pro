import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { ago } from "@/lib/format";
import { BrowserTabs } from "../../_components/nav";
import { A, Figures, Filters, H2, Pick, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { count, percent, words } from "../../_lib/text";
import { COMPAT, Compatibility, DataSources, Failures, METHODS, Pages, type Compat } from "./_parts";
export const metadata: Metadata = { title: "Store compatibility" };
export default async function CompatibilityPage({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, c = await a.load<Compat>("admin_compatibility"), n = (s: string) => c.stores.filter((x) => x.status === s).length, shown = q.show && COMPAT[q.show] ? c.stores.filter((s) => s.status === q.show) : c.stores, stores = c.stores.map((s): [string, string] => [s.id, s.name]);
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="Which stores work, how their prices are read, and which products are really monitored. Only real readings count." /><BrowserTabs />
    <Figures items={[...Object.entries(COMPAT).map(([k, [, label]]) => ({ label, value: count(n(k)), warn: k === "needs_person" && n(k) > 0 }))]} />
    <Figures items={[{ label: "Products monitored now", value: count(c.states.active) }, { label: "Waiting for a first price", value: count(c.states.pending) }, { label: "Suspended", value: count(c.states.unavailable), warn: (c.states.unavailable ?? 0) > 0 }, { label: "Failing or late", value: count((c.states.trouble ?? 0) + (c.states.delayed ?? 0) + (c.states.gone ?? 0)) }]} />
    <section><H2>Stores</H2><Filters><Pick name="show" label="Stores" value={q.show} options={[["", "All"], ...Object.entries(COMPAT).map(([k, [, l]]): [string, string] => [k, l])]} /></Filters>
      <Table label="Stores" head={["Store", "Compatibility", "Using now", "Works with", "Products monitored", "Last success", "Last refusal"]} empty="No stores match." min={980}>{shown.map((s) => { const all = Object.values(s.pages).reduce((x, y) => x + y, 0), works = s.sources.filter((x) => x.enabled && x.ok > 0); return <tr key={s.id}><td><A href={`/admin/browser/compatibility/${s.id}`}>{s.name}</A>{s.tasks > 0 && <span className="block text-sm text-muted">{count(s.tasks)} waiting for a person</span>}</td><td><Compatibility v={s.status} /></td><td>{s.using ? METHODS[s.using] : "Nothing yet"}</td><td className="text-sm">{works.length ? works.map((x) => `${METHODS[x.method]} ${percent(x.ok, x.runs)}`).join(", ") : "None proven"}</td><td className="num">{count(s.pages.active)} of {count(all)}</td><td>{s.last_success_at ? ago(s.last_success_at) : "Never"}</td><td>{s.restriction ? <>{words(s.restriction.category)}<span className="block text-sm text-muted">{ago(s.restriction.last_at)}</span></> : "None"}</td></tr>; })}</Table></section>
    <section><H2 note="Customers see the same state in their own words.">Products that aren&apos;t monitored right now</H2><Pages items={c.products} store /></section>
    <section><H2 note="The last 30 days.">Problems by type</H2><Table label="Problems by type" head={["Type", "Times", "Recovered", "Still failing", "Stopped", "Last"]} empty="No problems on record." min={620}>{c.failures.map((f) => <tr key={f.category}><td className="font-medium">{words(f.category)}</td><td className="num">{count(f.times)}</td><td className="num">{count(f.recovered)}</td><td className="num">{count(f.open)}</td><td className="num">{count(f.stopped)}</td><td>{ago(f.last_at)}</td></tr>)}</Table></section>
    <section><H2>Latest problems and what was done</H2><Failures items={c.recent} store /></section>
    <section><H2 note="Sources that don't visit the store. They are used first where they cover a product.">Feeds and data providers</H2><DataSources items={c.data_sources.filter((d) => !d.supplier_id)} stores={stores} write={a.can("operations.write")} /></section></div>;
}
