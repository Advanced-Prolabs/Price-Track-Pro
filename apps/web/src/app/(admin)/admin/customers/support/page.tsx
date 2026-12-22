import type { Metadata } from "next";
import { updateSupport } from "@/actions/admin";
import { Badge, Card, Field, PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { Act } from "../../_components/form";
import { Tabs } from "../../_components/nav";
import { A, Check, Filters, Pager, Pick, Status } from "../../_components/parts";
import { requireAdmin, rows, type Search } from "../../_lib/admin";
import { PAGE, pageOf, words } from "../../_lib/text";
export const metadata: Metadata = { title: "Support requests" };
interface Req { id: string; user_id: string | null; category: string; subject: string; message: string; status: string; assigned_to: string | null; resolution: string | null; created_at: string }
const KINDS = ["question", "complaint", "billing", "wrong_price", "wrong_match", "privacy", "other"];
export default async function Support({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("support.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page), status = q.status ?? "waiting", id = /^[0-9a-f-]{36}$/.test(q.id ?? "") ? q.id! : null;
  let s = a.db.from("support_requests").select("*", { count: "exact" });
  if (id) s = s.eq("id", id); else { s = status === "waiting" ? s.neq("status", "resolved") : status === "resolved" ? s.eq("status", "resolved") : s; if (KINDS.includes(q.category ?? "")) s = s.eq("category", q.category!); if (q.mine === "1") s = s.eq("assigned_to", a.userId); }
  const { data, count } = await rows<Req>(s.order("created_at", { ascending: status !== "resolved" }).range(PAGE * (page - 1), PAGE * page - 1));
  return <><PageHead title="Support requests" lead="Oldest first. The customer gets your answer by email and on their support page." />{a.can("customers.read") && <Tabs items={[["/admin/customers", "Accounts"], ["/admin/customers/support", "Support requests"]]} />}
    <Filters><Pick name="status" label="Status" value={status} options={[["waiting", "Waiting"], ["resolved", "Answered"], ["all", "All"]]} /><Pick name="category" label="About" value={q.category} options={[["", "Anything"], ...KINDS.map((k): [string, string] => [k, words(k)])]} /><Pick name="mine" label="Handled by" value={q.mine} options={[["", "Anyone"], ["1", "Me"]]} /></Filters>
    {data.length ? <ul className="space-y-4">{data.map((r) => { const due = r.category === "privacy" && r.status !== "resolved" ? new Date(Date.parse(r.created_at) + 30 * 864e5) : null; return <li key={r.id}><Card><div className="flex flex-wrap items-start justify-between gap-2"><h2 className="font-semibold">{r.subject}</h2><div className="flex flex-wrap gap-1.5"><Badge tone={["complaint", "privacy"].includes(r.category) ? "warn" : "plain"}>{words(r.category)}</Badge><Status v={r.status} /></div></div>
      <p className="mt-0.5 text-sm text-muted">{dateTime(r.created_at)}{r.assigned_to ? (r.assigned_to === a.userId ? ", handled by you" : ", handled by another administrator") : ", nobody assigned"}{r.user_id && a.can("customers.read") && <>. <A href={`/admin/customers/${r.user_id}`}>Open account</A></>}</p>
      {due && <p className={`mt-2 text-sm font-medium ${due.getTime() < Date.now() + 5 * 864e5 ? "text-up" : "text-warn"}`}>Answer privacy requests within 30 days: due {dateTime(due.toISOString())}</p>}
      <p className="mt-3 max-w-prose whitespace-pre-wrap [overflow-wrap:anywhere]">{r.message}</p>{r.resolution && <div className="mt-3 max-w-prose border-l-2 border-brand pl-3"><p className="text-sm font-medium text-muted">Our answer</p><p className="whitespace-pre-wrap">{r.resolution}</p></div>}
      {a.can("support.write") && <div className="mt-4"><Act open={r.resolution ? "Change" : "Answer or assign"} action={updateSupport} label="Save" reason={false} hidden={{ id: r.id }}><Field label="Answer to the customer" hint="Leave empty to change only the status."><textarea className="field" name="answer" rows={4} maxLength={5000} /></Field><Field label="Status"><select className="field" name="status" defaultValue={r.status === "open" ? "resolved" : r.status}><option value="open">Open</option><option value="in_progress">In progress</option><option value="resolved">Answered</option></select></Field><Check name="take" label="Assign to me" on={!r.assigned_to} /></Act></div>}</Card></li>; })}</ul> : <p className="rounded-xl border border-dashed border-line bg-card px-5 py-10 text-center text-muted">No requests match.</p>}
    <Pager page={page} total={count} params={q} path="/admin/customers/support" /></>;
}
