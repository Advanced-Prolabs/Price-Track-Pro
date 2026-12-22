import type { Metadata } from "next";
import { Badge, Notice, PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { LogTabs } from "../_components/nav";
import { Filters, Find, Pager, Pick, Table } from "../_components/parts";
import { requireAdmin, rows, type Search } from "../_lib/admin";
import { count, PAGE, pageOf, words } from "../_lib/text";
export const metadata: Metadata = { title: "App errors" };
interface Log { id: number; at: string; source: string; level: string; message: string; place: string | null; version: string | null; detail: Record<string, string> }
export default async function Logs({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("system.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page); let f = a.db.from("app_logs").select("*", { count: "exact" });
  if (q.source) f = f.eq("source", q.source); if (q.level) f = f.eq("level", q.level); if (q.q) f = f.ilike("message", `%${q.q.replace(/[%_\\]/g, "\\$&")}%`);
  const { data, count: total } = await rows<Log>(f.order("id", { ascending: false }).range((page - 1) * PAGE, page * PAGE - 1));
  return <><PageHead title="Logs and history" lead="Errors and warnings from the website and the trackers. Email addresses, phone numbers and keys are taken out before saving, and rows are kept for 90 days." /><LogTabs system security={a.can("security.read")} />
    {!process.env.SUPABASE_SECRET_KEY && <div className="mb-4"><Notice tone="warn">Website errors aren&apos;t being saved here, because the website doesn&apos;t have SUPABASE_SECRET_KEY. Add it in Vercel and deploy again. Until then, they are only in Vercel&apos;s own logs.</Notice></div>}
    <Filters><Pick name="source" label="From" value={q.source} options={[["", "Anywhere"], ["website", "Website"], ["tracker", "Trackers"]]} /><Pick name="level" label="Level" value={q.level} options={[["", "Any"], ["error", "Errors"], ["warn", "Warnings"]]} /><Find label="Message contains" value={q.q} /></Filters>
    <Table label="App errors" min={520} head={["Message", "From", "When"]} empty={q.q || q.source || q.level ? "Nothing matches." : "No errors or warnings saved."}>{data.map((x) => <tr key={x.id}><td className="[overflow-wrap:anywhere]">{x.message}{x.place && <span className="block text-sm text-muted">{x.place}{x.version ? `, version ${x.version.slice(0, 7)}` : ""}</span>}
      {!!Object.keys(x.detail).length && <details className="mt-1 text-sm"><summary className="cursor-pointer text-brand">Details</summary><dl className="mt-1 space-y-0.5">{Object.entries(x.detail).map(([k, v]) => <div key={k}><dt className="inline font-medium">{words(k)}: </dt><dd className="inline whitespace-pre-wrap">{v}</dd></div>)}</dl></details>}</td><td>{words(x.source)}<span className="mt-1 block"><Badge tone={x.level === "error" ? "bad" : "warn"}>{x.level === "error" ? "Error" : "Warning"}</Badge></span></td><td className="whitespace-nowrap">{dateTime(x.at)}</td></tr>)}</Table>
    <Pager page={page} total={total} params={q} path="/admin/logs" />{!!total && total <= PAGE && <p className="mt-3 text-sm text-muted">{count(total)} in all</p>}</>;
}
