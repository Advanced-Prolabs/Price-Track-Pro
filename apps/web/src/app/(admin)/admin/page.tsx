import type { Metadata } from "next";
import { saveSetting } from "@/actions/admin";
import { Badge, ButtonLink, Notice, PageHead } from "@/components/ui";
import { ago, money } from "@/lib/format";
import { Columns } from "./_components/columns";
import { A, Figures, Panel } from "./_components/parts";
import { SettingRow, type Setting } from "./_components/setting";
import { requireAdmin, rows } from "./_lib/admin";
import { LABEL, services, TONE } from "./_lib/services";
import { count, percent } from "./_lib/text";
import type { Business, Commercial, Extraction, Health } from "./_lib/types";
export const metadata: Metadata = { title: { absolute: "Admin overview | Price Track Pro" } };
export default async function Overview() {
  const a = await requireAdmin(); if (a.stop) return a.stop;
  const t = Date.now(); let took = 0;
  const [ops, sys, biz, people, open, business, switches, faults] = await Promise.all([a.can("operations.read") ? a.load<Extraction>("admin_extraction_summary", { p_days: 14 }) : null, a.can("system.read") ? a.load<Health>("admin_system_health").then((h) => { took = Date.now() - t; return h; }) : null, a.can("billing.read") ? a.load<Commercial>("admin_commercial_summary") : null,
    a.can("customers.read") ? a.load<{ total: number }>("admin_customers") : null, a.can("support.read") ? a.db.from("support_requests").select("id", { count: "exact", head: true }).neq("status", "resolved") : null, a.can("system.read") ? a.load<Business>("business_details") : null,
    a.can("system.read") ? rows<Setting>(a.db.from("system_settings").select("*").in("key", SWITCHES)) : null, a.can("system.read") ? a.db.from("app_logs").select("id", { count: "exact", head: true }).eq("level", "error").gt("at", new Date(t - 864e5).toISOString()) : null]);
  const runs = ops?.days.reduce((n, d) => n + d.read + d.held + d.failed + d.refused, 0) ?? 0, ok = ops?.days.reduce((n, d) => n + d.read + d.held, 0) ?? 0, workers = sys?.workers.filter((w) => w.online).length ?? 0;
  const todo = [open?.count ? { label: "Support requests waiting", value: count(open.count), href: "/admin/customers/support", warn: true } : null, ops?.held_open ? { label: "Prices to review", value: count(ops.held_open), href: "/admin/extraction/prices", warn: true } : null, ops?.matches_open ? { label: "Product matches to review", value: count(ops.matches_open), href: "/admin/extraction/matches", warn: true } : null,
    biz?.past_due ? { label: "Payments overdue", value: count(biz.past_due), href: "/admin/billing", warn: true } : null, sys && !workers ? { label: "Trackers running", value: "0", note: "Prices are not being checked", href: "/admin/health", warn: true } : null, sys?.scheduler.overdue ? { label: "Late price checks", value: count(sys.scheduler.overdue), href: "/admin/health", warn: true } : null,
    faults?.count ? { label: "App errors in 24 hours", value: count(faults.count), href: "/admin/logs?level=error", warn: true } : null, business?.is_placeholder ? { label: "Made-up business details", value: count(business.placeholders.length), note: "Replace before launch", href: "/admin/configuration", warn: true } : null].filter((x) => x !== null);
  return <div className="space-y-8"><PageHead title="Admin overview">{a.can("security.write") && <ButtonLink href="/admin/customers/new" kind="secondary">Add user</ButtonLink>}</PageHead>
    {!a.twoStep && <Notice tone="warn">Only a password protects your administrator account. We recommend two-step sign-in, so a stolen password isn&apos;t enough. <A href="/admin/sign-in">Turn it on</A></Notice>}
    <section aria-labelledby="todo"><h2 id="todo" className="mb-3 text-lg font-semibold">Needs attention</h2>{todo.length ? <Figures items={todo} /> : <p className="rounded-xl border border-line bg-card p-5 text-muted">Nothing is waiting in the areas your role covers.</p>}</section>
    {sys && switches && <Panel title="App status" note={<>Details are in <A href="/admin/health">System health</A>.</>}><ul className="mb-3 grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-3">{services(sys, took).map((x) => <li key={x.name}><p className="flex items-center gap-2 font-medium">{x.name}<Badge tone={TONE[x.state]}>{LABEL[x.state]}</Badge></p><p className="text-sm text-muted">{x.text}</p></li>)}</ul>
      <div className="border-t border-line/70">{SWITCHES.map((k) => switches.data.find((x) => x.key === k)).filter((x) => x !== undefined).map((x) => <SettingRow key={x.key} s={x} write={a.can("system.write") || a.can({ monitoring_enabled: "operations.write", trials_enabled: "billing.write" }[x.key] ?? "system.write")} action={saveSetting} />)}</div></Panel>}
    {(biz || people) && <section aria-labelledby="biz"><h2 id="biz" className="mb-3 text-lg font-semibold">Business</h2><Figures items={[...(people ? [{ label: "Customers", value: count(people.total), href: "/admin/customers" }] : []), ...(biz ? [{ label: "Monthly recurring revenue", value: money(biz.mrr_cents), note: "Includes GST" }, { label: "Paying subscribers", value: count(biz.subscribers), href: "/admin/subscriptions" }, { label: "Active trials", value: count(biz.trials_active) }, { label: "Cancelled in 30 days", value: count(biz.cancelled_30d) }] : [])]} /></section>}
    {ops && <Panel title="Price checks, last 14 days" note={`${count(runs)} checks. ${percent(ok, runs)} read a price or stock status.${ops.queue.oldest_ready_at ? ` The oldest waiting check was due ${ago(ops.queue.oldest_ready_at)}.` : ""}`}><Columns title="Price checks each day" series={["Read", "Held for review", "Failed", "Refused by store"]} data={ops.days.map((d) => ({ label: dayName(d.day), tick: dayName(d.day), values: [d.read, d.held, d.failed, d.refused] }))} /></Panel>}</div>;
}
const dayName = (d: string) => new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", day: "numeric", month: "short" }).format(new Date(d));
const SWITCHES = ["maintenance_mode", "monitoring_enabled", "trials_enabled"];
