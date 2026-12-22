import { Badge } from "@/components/ui";
import { dateTime, money, reason } from "@/lib/format";
import { Out, Table } from "../../_components/parts";
import { seconds, SUPPORT, words } from "../../_lib/text";
import type { Candidate, Reading } from "./types";

export const Support = ({ v }: { v: string }) => { const [tone, text] = SUPPORT[v] ?? ["plain", words(v)]; return <Badge tone={tone}>{text}</Badge>; };
const HEALTH: Record<string, ["ok" | "warn" | "bad" | "plain", string]> = { good: ["ok", "Healthy"], watch: ["warn", "Watch"], poor: ["bad", "Poor"], unknown: ["plain", "Too few checks"] };
export const Health = ({ v }: { v: string }) => { const [tone, text] = HEALTH[v] ?? HEALTH.unknown!; return <Badge tone={tone}>{text}</Badge>; };
export const METHOD: Record<string, string> = { static: "Page source", browser: "Full browser", api: "Official feed", human: "A person" };
const SOURCE: Record<string, string> = { json_ld: "Product data", microdata: "Page markup", meta: "Page details", embedded: "Data inside the page", network: "Data the page loaded", adapter: "Saved location", dom: "Page text", rendered: "Seen on screen", human: "A person", api: "Official feed" };
const READY: Record<string, string> = { ready: "Product and price were on screen", price_unstable: "The price kept changing", no_price_seen: "No price appeared", no_product_seen: "No product appeared", challenge: "The store asked for a human check" };
/** Every amount found on a page and what each was taken to mean. */
export function Candidates({ items, label = "Amounts found on the page" }: { items: Candidate[]; label?: string }) {
  return <Table label={label} head={["Amount", "Taken as", "Found in", "Where"]} empty="No amounts were found." min={480}>{items.map((c, i) => <tr key={i} className={["current", "sale"].includes(c.kind) ? "" : "text-muted"}><td className="num font-medium">{money(c.amountCents)}{c.currency && c.currency !== "AUD" ? ` ${c.currency}` : ""}</td><td>{c.kind === "current" ? "The price" : c.kind === "sale" ? "Sale price" : words(c.kind)}</td><td>{SOURCE[c.source] ?? words(c.source)}</td><td className="max-w-xs text-sm [overflow-wrap:anywhere]">{c.evidence}</td></tr>)}</Table>;
}
/** One reading with its evidence folded away. */
export function ReadingCard({ r, name }: { r: Reading; name?: boolean }) {
  const d = r.detail, failed = (d.checks ?? []).filter((c) => !c.passed);
  return <li className="rounded-xl border border-line bg-card p-4"><div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><p className="font-medium [overflow-wrap:anywhere]">{name ? r.title ?? "Untitled page" : reason(r.reason)}</p><p className="text-sm text-muted">{name && <>{r.retailer ?? "Unknown store"}. {reason(r.reason)} </>}{dateTime(r.created_at)}{r.http_status ? `, HTTP ${r.http_status}` : ""}. <Out href={r.final_url ?? r.url ?? null}>Open the page</Out></p></div>
    <p className="text-sm text-muted">{d.confidence ? <>Confidence <span className="num font-medium text-ink">{d.confidence.score}</span></> : null}</p></div>
    <details className="mt-3"><summary className="cursor-pointer text-[15px] font-medium text-brand">Show the evidence</summary><div className="mt-3 space-y-4">
      <dl className="grid gap-x-6 gap-y-2 text-[15px] sm:grid-cols-2">{([["Read with", d.method ? METHOD[d.method] ?? d.method : null], ["Rules used", d.adapter], ["Page loading", d.readiness ? `${READY[d.readiness.outcome] ?? d.readiness.outcome}, ${seconds(d.readiness.ms)}` : null], ["Browser time", d.browser_ms ? seconds(d.browser_ms) : null], ["Checks that failed", failed.length ? failed.map((c) => `${words(c.name)} (${c.detail})`).join(", ") : null], ["Points taken off", d.confidence?.penalties.length ? d.confidence.penalties.map((p) => p.reason).join(", ") : null]] as [string, string | null | undefined][]).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt className="text-sm text-muted">{k}</dt><dd className="[overflow-wrap:anywhere]">{v}</dd></div>)}</dl>
      {!!d.notes?.length && <ul className="list-disc pl-5 text-[15px]">{d.notes.map((n, i) => <li key={i} className="[overflow-wrap:anywhere]">{n}</li>)}</ul>}
      <Candidates items={d.candidates ?? []} />{r.shot && <Shot id={r.shot} />}</div></details></li>;
}
export const Shot = ({ id }: { id: string }) => <a href={`/admin/browser/shot/reading/${id}`} target="_blank" rel="noreferrer" className="block"><img src={`/admin/browser/shot/reading/${id}`} alt="The page as our browser saw it" loading="lazy" className="w-full rounded-lg border border-line" /></a>;
/** Who may be asked for a page's price, and what to do when a store is closed. */
export const Closed = () => <p className="text-[15px] text-muted">This store is switched off, restricted or refusing checks, so our browser doesn&apos;t open it. You can look at the page in your own browser and enter the price by hand.</p>;
