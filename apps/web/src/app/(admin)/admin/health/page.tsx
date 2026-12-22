import type { Metadata } from "next";
import { recordBackupCheck } from "@/actions/admin";
import { Badge, PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { providerHealth } from "@/lib/billing/admin";
import { Act } from "../_components/form";
import { A, Bars, Facts, H2, Out, Panel, Table } from "../_components/parts";
import { WorkerTable } from "../_components/workers";
import { requireAdmin } from "../_lib/admin";
import { LABEL, services, TONE } from "../_lib/services";
import type { Health } from "../_lib/types";
export const metadata: Metadata = { title: "System health" };
export default async function HealthPage() {
  const a = await requireAdmin("system.read"); if (a.stop) return a.stop; const t = Date.now(), [h, pay] = await Promise.all([a.load<Health>("admin_system_health"), providerHealth()]), took = Date.now() - t;
  const items = services(h, took, pay);
  return <div className="space-y-8"><PageHead title="System health" lead={`As of ${dateTime(new Date().toISOString())}`} />
    <Table label="Services" head={["Service", "State", "Detail"]} empty="">{items.map((i) => <tr key={i.name}><th scope="row" className="px-4 py-3 text-left align-top font-semibold">{i.name}</th><td><Badge tone={TONE[i.state]}>{LABEL[i.state]}</Badge></td><td>{i.text}</td></tr>)}</Table>
    <section><H2>Trackers</H2><WorkerTable items={h.workers} /></section>
    <div className="grid gap-6 xl:grid-cols-2"><Panel title="Backups" note={<>This page can&apos;t see whether a backup finished. Check in the <Out href="https://supabase.com/dashboard/project/_/database/backups/scheduled">Supabase dashboard</Out>, then record it here.</>}><Facts items={[["Last checked by a person", h.backup.last_check ? `${dateTime(h.backup.last_check.at)}. ${h.backup.last_check.note}` : "Never"], ["Change log last saved by the database", h.backup.last_archived_at ? dateTime(h.backup.last_archived_at) : "Not reported"]]} />{a.can("system.write") && <div className="mt-4"><Act open="Record a backup check" action={recordBackupCheck} label="Record check" reasonHint="Say what you checked, such as the backup date or a test restore." /></div>}</Panel><Panel title="Largest tables"><Bars unit=" MB" items={(h.database.tables ?? []).map((x) => ({ label: x.name, n: Math.round(x.bytes / 1e4) / 100 }))} /></Panel></div>
    <section><H2 note={<>From price checks, messages and payments. Website and tracker errors are in <A href="/admin/logs">Logs</A>.</>}>Latest errors</H2><Table label="Latest errors" head={["When", "Where", "Error"]} empty="No errors on record.">{h.errors.map((e, i) => <tr key={i}><td className="whitespace-nowrap">{dateTime(e.at)}</td><td>{e.source}</td><td className="[overflow-wrap:anywhere]">{e.message}</td></tr>)}</Table></section></div>;
}
