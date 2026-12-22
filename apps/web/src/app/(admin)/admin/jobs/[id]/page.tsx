import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { retryJob } from "@/actions/admin";
import { Notice, PageHead } from "@/components/ui";
import { dateTime, money, reason } from "@/lib/format";
import { Act } from "../../_components/form";
import { ObservationTable } from "../../_components/prices";
import { A, Facts, H2, Out, Panel, Status, Table } from "../../_components/parts";
import { requireAdmin, rows } from "../../_lib/admin";
import { seconds, words } from "../../_lib/text";
import { OBSERVATION, type Observation } from "../../_lib/types";
export const metadata: Metadata = { title: "Job" };
interface Cand { kind: string; source: string; amountCents: number; currency: string | null; evidence?: string }
interface J { id: string; kind: string; status: string; run_at: string; attempts: number; max_attempts: number; locked_by: string | null; last_error: string | null; duration_ms: number | null; created_at: string; finished_at: string | null; listing_id: string | null; listing: { title: string | null; url: string; product_id: string | null } | null; retailer: { id: string; name: string } | null; extraction_diagnostics: { id: string; url: string; final_url: string | null; http_status: number | null; reason: string | null; created_at: string; detail: { candidates?: Cand[]; notes?: string[] } }[] }
export default async function Job({ params }: { params: Promise<{ id: string }> }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const { id } = await params; if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const [{ data: [j] }, { data: obs }] = await Promise.all([rows<J>(a.db.from("monitoring_jobs").select("*,listing:product_listings(title,url,product_id),retailer:retailers(id,name),extraction_diagnostics(*)").eq("id", id)), rows<Observation>(a.db.from("price_observations").select(OBSERVATION).eq("job_id", id))]); if (!j) notFound(); const write = a.can("operations.write"), code = j.last_error?.split(":")[0];
  return <div className="space-y-6"><PageHead title={j.listing?.title ?? "New link check"}><Status v={j.status} /></PageHead>{code && !["succeeded", "cancelled"].includes(j.status) && <Notice tone="warn">{reason(code)}</Notice>}
    <Panel title="Check"><Facts items={[["Store", j.retailer ? <A key="r" href={`/admin/retailers/${j.retailer.id}`}>{j.retailer.name}</A> : null], ["Page", j.listing ? <Out key="u" href={j.listing.url}>{j.listing.url}</Out> : null], ["Created", dateTime(j.created_at)], ["Finished", j.finished_at ? dateTime(j.finished_at) : "Not yet"], ["Tries", `${j.attempts} of ${j.max_attempts}`], ["Time taken", seconds(j.duration_ms)], ["Tracker", j.locked_by], ["Error code", j.last_error]]} />{write && j.listing_id && ["failed", "dead", "cancelled"].includes(j.status) && <div className="mt-5"><Act open="Check again" action={retryJob} label="Queue check" hidden={{ id }} /></div>}</Panel>
    {j.extraction_diagnostics.map((d) => <Panel key={d.id} title="Diagnostics" note="Kept for 30 days."><Facts items={[["Answer from the store", d.http_status ? `HTTP ${d.http_status}` : "None"], ["Ended at", d.final_url]]} />{!!d.detail.notes?.length && <ul className="mt-4 list-inside list-disc text-[15px]">{d.detail.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}<div className="mt-4"><H2>Amounts found on the page</H2><Table label="Amounts found" head={["Amount", "Read as", "Found in", "Where"]} empty="No amounts were found.">{(d.detail.candidates ?? []).slice(0, 40).map((c, i) => <tr key={i}><td className="num">{money(c.amountCents)}{c.currency && c.currency !== "AUD" ? ` ${c.currency}` : ""}</td><td>{words(c.kind)}</td><td>{words(c.source)}</td><td className="max-w-sm text-sm [overflow-wrap:anywhere]">{(c.evidence ?? "").slice(0, 200)}</td></tr>)}</Table></div></Panel>)}
    <section><H2>What was recorded</H2><ObservationTable items={obs} write={write} /></section></div>;
}
