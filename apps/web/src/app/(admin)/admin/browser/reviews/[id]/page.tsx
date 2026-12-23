import type { Metadata } from "next";
import { PriceByHand } from "../../compatibility/_parts";
import { notFound } from "next/navigation";
import { openBrowser, reviewTask, startDiagnosis } from "@/actions/browser";
import { ButtonLink, PageHead } from "@/components/ui";
import { ago, dateTime, money, reason } from "@/lib/format";
import { Act } from "../../../_components/form";
import { A, Facts, H2, Out, Panel } from "../../../_components/parts";
import { requireAdmin } from "../../../_lib/admin";
import { count, ended, TASK, words } from "../../../_lib/text";
import { Candidates, Closed, ReadingCard, Shot } from "../../_parts/parts";
import type { Candidate, Tasks } from "../../_parts/types";
export const metadata: Metadata = { title: "Needs a person" };
export default async function Review({ params }: { params: Promise<{ id: string }> }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const { id } = await params; if (!/^[0-9a-f-]{36}$/.test(id)) notFound(); const t = (await a.load<Tasks>("admin_review_tasks", { p_id: id })).rows[0]; if (!t) notFound();
  const write = a.can("operations.write"), live = ["open", "in_progress"].includes(t.status), [name, about] = TASK[t.kind] ?? [t.kind, ""], m = t.more!, notes = Array.isArray(t.detail.notes) ? (t.detail.notes as string[]) : [], found = Array.isArray(t.detail.candidates) ? (t.detail.candidates as Candidate[]) : [];
  return <div className="space-y-6"><PageHead title={`${name}: ${t.title ?? t.retailer ?? t.domain}`} lead={about}><ButtonLink kind="secondary" href="/admin/browser/reviews">Back to the list</ButtonLink></PageHead>
    <Panel title="What happened"><Facts items={[["Page", t.url ? <Out key="u" href={t.url}>{t.url}</Out> : null], ["Store", t.retailer_id ? <A key="s" href={`/admin/browser/stores/${t.retailer_id}`}>{t.retailer}</A> : t.domain], ...(t.kind === "adapter_update" ? [] : [["Cause", t.reason ? (t.reason === "no_suggestion" ? "The page was read, but no price was certain enough to learn from." : reason(t.reason)) : "None recorded"] as [string, string]]), ["Seen", `${count(t.occurrences)} ${t.occurrences === 1 ? "time" : "times"}, last ${ago(t.last_seen_at)}`], ...(t.listing_id ? [["Price customers see now", money(t.current_cents)] as [string, string], ["Customers waiting", count(t.watchers)] as [string, string]] : []), ...(live ? [["With", t.mine ? "You" : t.assigned_name ?? "Nobody yet"] as [string, string]] : [["Finished", `${dateTime(t.resolved_at)}. ${t.resolution ?? ""}`] as [string, string]])]} />{!!notes.length && <ul className="mt-4 list-disc pl-5 text-[15px]">{notes.map((n, i) => <li key={i} className="[overflow-wrap:anywhere]">{n}</li>)}</ul>}</Panel>
    {live && t.reason === "regression" && <p className="text-[15px]">The rules in use read a saved page of this store wrongly: {money((t.detail.cents as number | null) ?? null)} instead of {money((t.detail.expected as number | null) ?? null)}. They stay in use until someone decides. </p>}
    {live && t.kind === "adapter_update" && <p className="text-[15px]">See the tests and decide on <A href={`/admin/browser/stores/${t.retailer_id}`}>the store&apos;s page</A>.</p>}
    {write && live && (t.kind !== "adapter_update" || t.reason === "regression") && <section><H2>What you can do</H2><div className="space-y-3">{t.retailer_id && !t.may_visit && <Closed />}<div className="flex flex-wrap gap-2">
      {t.retailer_id && t.may_visit && t.url && <Act open="Open in the visible browser" title="Opens the page in a separate browser that you control from here. It can look, scroll, choose options and follow links. It can't type, sign in or buy." action={openBrowser} label="Open browser" hidden={{ task: t.id, ...(t.listing_id ? { listing: t.listing_id } : { retailer: t.retailer_id, url: t.url }) }} />}
      {t.listing_id && t.may_visit && <Act open="Look inside the page" title="Opens the page once more in our own browser and shows its requests, errors and settings." action={startDiagnosis} label="Start" hidden={{ listing: t.listing_id }} />}
      {t.listing_id && <PriceByHand listing={t.listing_id} />}{t.retailer_id && <ButtonLink kind="secondary" href={`/admin/browser/compatibility/${t.retailer_id}`}>Look for another source</ButtonLink>}
      {!t.mine && <Act open="Take this" action={reviewTask} label="Take it" hidden={{ id: t.id, action: "start" }} />}<Act open="Mark as done" action={reviewTask} label="Mark as done" hidden={{ id: t.id, action: "resolve" }} /><Act open="Set aside" action={reviewTask} label="Set aside" hidden={{ id: t.id, action: "dismiss" }} /></div></div></section>}
    {!!m.sessions.length && <Panel title="Visible browser sessions"><ul className="space-y-2 text-[15px]">{m.sessions.map((s) => <li key={s.id}>{dateTime(s.created_at)}, {s.steps} {s.steps === 1 ? "step" : "steps"}. {["requested", "opening", "open"].includes(s.status) ? (s.mine ? <A href={`/admin/browser/session/${s.id}`}>Still open</A> : "Open for someone else") : s.mine ? ended(s.end_reason) : words(s.end_reason)}</li>)}</ul></Panel>}
    {!!found.length && <section><H2>Amounts found on the page</H2><Candidates items={found} /></section>}
    {m.shot && <Panel title="Latest picture" note="Taken by our browser when the reading failed. Pictures are deleted after 14 days."><div className="max-w-3xl"><Shot id={m.shot} /></div></Panel>}
    {!!m.readings.length && <section><H2>Recent readings</H2><ul className="space-y-3">{m.readings.map((r) => <ReadingCard key={r.id} r={r} />)}</ul></section>}</div>;
}
