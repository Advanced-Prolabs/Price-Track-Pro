import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { ago, dateTime } from "@/lib/format";
import { LogTabs } from "../../_components/nav";
import { Figures, H2, Out, Table } from "../../_components/parts";
import { requireAdmin } from "../../_lib/admin";
import { bytes, count, seconds } from "../../_lib/text";
import type { DbActivity } from "../../_lib/types";
export const metadata: Metadata = { title: "Database" };
export default async function Database() {
  const a = await requireAdmin("system.read"); if (a.stop) return a.stop; const d = await a.load<DbActivity>("admin_database_activity"), wait = d.running.filter((r) => r.waiting_for === "Lock").length;
  return <div className="space-y-6"><PageHead title="Logs and history" lead={<>What the database is doing now, and its slowest work{d.since ? ` since ${dateTime(d.since)}` : ""}. The full text logs are in <Out href="https://supabase.com/dashboard/project/_/logs/postgres-logs">Supabase</Out>.</>} /><LogTabs system security={a.can("security.read")} />
    <Figures items={[{ label: "Read from memory", value: d.cache_hit === null ? "None yet" : `${d.cache_hit}%`, note: "Best above 95%", warn: d.cache_hit !== null && d.cache_hit < 90 }, { label: "Deadlocks", value: count(d.deadlocks), warn: d.deadlocks > 0 }, { label: "Rolled back", value: d.rolled_back === null ? "None yet" : `${d.rolled_back}%`, note: "Of all transactions" }, { label: "Connections", value: count(d.connections.reduce((n, c) => n + c.n, 0)), note: `${count(d.connections.reduce((n, c) => n + c.active, 0))} working` }, { label: "Waiting on a lock", value: count(wait), warn: wait > 0 }]} />
    <section><H2>Running for more than 5 seconds</H2><Table label="Running now" head={["For", "By", "Waiting for", "Query"]} empty="Nothing has been running that long.">{d.running.map((r, i) => <tr key={i}><td className="num">{count(r.seconds)} s</td><td>{r.role}</td><td>{r.waiting_for ?? "Nothing"}</td><td><code className="text-sm [overflow-wrap:anywhere]">{r.query}</code></td></tr>)}</Table></section>
    <section><H2 note="Queries that ran at least five times. Values are left out.">Slowest queries</H2>{d.slow === null ? <p className="text-muted">Turn on the pg_stat_statements extension in Supabase to see these.</p> : <Table label="Slowest queries" head={["Average", "Runs", "In all", "Query"]} empty="Nothing recorded yet.">{d.slow.map((s, i) => <tr key={i}><td className="num whitespace-nowrap">{seconds(Math.round(s.mean_ms))}</td><td className="num">{count(s.calls)}</td><td className="num whitespace-nowrap">{seconds(Math.round(s.total_ms))}</td><td><code className="text-sm [overflow-wrap:anywhere]">{s.query}</code></td></tr>)}</Table>}</section>
    <section><H2>Tables</H2><Table label="Tables" head={["Table", "Rows, about", "Size", "Removed rows to clear", "Last cleaned"]} empty="No tables.">{d.tables.map((t) => <tr key={t.name}><td>{t.name}</td><td className="num">{count(t.rows)}</td><td className="num">{bytes(t.bytes)}</td><td className="num">{count(t.dead)}</td><td>{t.cleaned_at ? ago(t.cleaned_at) : "Not yet"}</td></tr>)}</Table></section></div>;
}
