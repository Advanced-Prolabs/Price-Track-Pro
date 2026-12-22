import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { LogTabs } from "../../_components/nav";
import { A, Pager, Table } from "../../_components/parts";
import { requireAdmin, type Search } from "../../_lib/admin";
import { pageOf, SIGN_IN, words } from "../../_lib/text";
export const metadata: Metadata = { title: "Sign-ins" };
export default async function SignIns({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("security.read"); if (a.stop) return a.stop;
  const q = await searchParams, page = pageOf(q.page), r = await a.load<{ total: number; rows: { at: string; action: string; user_id: string | null; who: string | null }[] }>("admin_sign_ins", { p_page: page });
  return <><PageHead title="Logs and history" lead="Sign-ins, registrations, password changes and two-step sign-in, newest first. Wrong passwords are only in Supabase's own Auth logs." /><LogTabs system={a.can("system.read")} security />
    <Table label="Sign-ins" head={["When", "What", "Who"]} empty="Nothing recorded. If people are signing in, turn on “Write audit logs to the database” under Authentication, Audit Logs in Supabase." min={480}>{r.rows.map((x, i) => <tr key={i}><td className="whitespace-nowrap">{dateTime(x.at)}</td><td>{SIGN_IN[x.action] ?? words(x.action)}</td><td>{x.user_id && a.can("customers.read") ? <A href={`/admin/customers/${x.user_id}`}>{x.who ?? "Account"}</A> : x.who === "service_role" ? "Supabase dashboard or a server" : x.who ?? "Deleted account"}</td></tr>)}</Table>
    <Pager page={page} total={r.total} params={q} path="/admin/logs/sign-ins" /></>;
}
