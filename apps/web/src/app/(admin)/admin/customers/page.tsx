import type { Metadata } from "next";
import { Badge, ButtonLink, Notice, PageHead } from "@/components/ui";
import { date } from "@/lib/format";
import { Tabs } from "../_components/nav";
import { A, Filters, Find, Pager, Pick, Status, Table } from "../_components/parts";
import { requireAdmin, type Search } from "../_lib/admin";
import { count, pageOf } from "../_lib/text";
import type { AdminPlan, CustomerRow } from "../_lib/types";
export const metadata: Metadata = { title: "Customers" };
export default async function Customers({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("customers.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page);
  const [r, plans] = await Promise.all([a.load<{ total: number; rows: CustomerRow[] }>("admin_customers", { p_query: q.q ?? "", p_status: q.status ?? "", p_plan: q.plan ?? "", p_page: page }), a.load<AdminPlan[]>("admin_plans")]);
  return <><PageHead title="Customers" lead={`${count(r.total)} ${r.total === 1 ? "account" : "accounts"}. Opening an account shows personal details and is recorded.`}>{a.can("security.write") && <ButtonLink href="/admin/customers/new">Add user</ButtonLink>}</PageHead>{a.can("support.read") && <Tabs items={[["/admin/customers", "Accounts"], ["/admin/customers/support", "Support requests"]]} />}
    {q.deleted && <div className="mb-4"><Notice tone="ok" role="status">The account was deleted.</Notice></div>}
    <Filters label="Search"><Find label="Email, name or account id" value={q.q} /><Pick name="status" label="Account" value={q.status} options={[["", "Any"], ["active", "Active"], ["suspended", "Suspended"], ["unverified", "Email not confirmed"], ["past_due", "Payment overdue"]]} /><Pick name="plan" label="Plan" value={q.plan} options={[["", "Any"], ["none", "No plan"], ["exempt", "No plan needed"], ["trial", "Trial"], ...plans.filter((p) => !p.is_trial).map((p): [string, string] => [p.code, p.name])]} /></Filters>
    <Table label="Customers" head={["Customer", "Account", "Plan", "Trial", "Products", "Joined"]} empty="No accounts match." min={820}>{r.rows.map((c) => <tr key={c.id}><td><A href={`/admin/customers/${c.id}`}>{c.display_name ?? c.email}</A>{c.display_name && <span className="block text-sm text-muted">{c.email}</span>}</td><td><div className="flex flex-wrap gap-1"><Status v={c.status} />{!c.verified && <Badge tone="warn">Email not confirmed</Badge>}</div></td>
      <td>{c.plan_code === "owner" ? "Owner, free" : c.plan_code === "exempt" ? "No plan needed" : c.plan ? <>{c.plan}{c.source === "admin_grant" ? " (granted)" : ""}<span className="block text-sm text-muted">{c.subscription_status === "past_due" ? "Payment overdue" : `Until ${date(c.current_period_end)}`}</span></> : <span className="text-muted">None</span>}</td><td>{c.trial_status ? <><Status v={c.trial_status} /><span className="block text-sm text-muted">{date(c.trial_ends_at)}</span></> : <span className="text-muted">None</span>}</td><td className="num">{c.products}</td><td>{date(c.created_at)}</td></tr>)}</Table>
    <Pager page={page} total={r.total} params={q} path="/admin/customers" /></>;
}
