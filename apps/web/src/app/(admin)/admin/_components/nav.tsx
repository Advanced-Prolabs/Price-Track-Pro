"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, ArrowLeft, Bell, Brain, ChartNoAxesCombined, CreditCard, Gauge, Layers, ListChecks, Menu, Package, Scale, ScrollText, Search, Settings2, ShieldCheck, Store, Users, X } from "lucide-react";
const ITEMS = [["", "Admin overview", Gauge, ""], ["/customers", "Customers", Users, "customers.read support.read"], ["/subscriptions", "Subscriptions", Layers, "billing.read"], ["/billing", "Billing", CreditCard, "billing.read"], ["/products", "Products", Package, "operations.read"], ["/retailers", "Retailers", Store, "operations.read"],
  ["/extraction", "Extraction intelligence", Brain, "operations.read"], ["/jobs", "Monitoring jobs", ListChecks, "operations.read"], ["/notifications", "Alerts and notifications", Bell, "operations.read"], ["/history", "Historical data", ChartNoAxesCombined, "operations.read"], ["/health", "System health", Activity, "system.read"],
  ["/logs", "Logs and history", ScrollText, "system.read security.read"], ["/security", "Security and audit", ShieldCheck, "security.read"], ["/configuration", "Configuration", Settings2, "system.read"], ["/legal", "Legal and compliance", Scale, "system.read"]] as const;
export function AdminNav({ permissions, children }: { permissions: string[]; children: ReactNode }) {
  const path = usePathname(), [open, setOpen] = useState(false); useEffect(() => setOpen(false), [path]);
  const link = "flex min-h-10 items-center gap-3 rounded-lg px-3 text-[15px] font-medium";
  const box = useRef<HTMLInputElement>(null), search = ["customers.read", "operations.read", "billing.read"].some((x) => permissions.includes(x));
  // "/" jumps to the search box, unless someone is typing.
  useEffect(() => { const on = (e: KeyboardEvent) => { if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return; e.preventDefault(); setOpen(true); requestAnimationFrame(() => box.current?.focus()); }; window.addEventListener("keydown", on); return () => window.removeEventListener("keydown", on); }, []);
  return <><button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="admin-nav" className="grid size-11 place-items-center rounded-lg hover:bg-brand-tint lg:hidden"><span className="sr-only">{open ? "Close menu" : "Open menu"}</span>{open ? <X /> : <Menu />}</button>
    <nav id="admin-nav" aria-label="Administration" className={`${open ? "block" : "hidden"} w-full lg:block`}>{search && <form action="/admin/search" role="search" className="relative mt-3 lg:mt-5"><Search size={16} aria-hidden className="pointer-events-none absolute left-3 top-3.5 text-muted" /><input ref={box} className="field !pl-9" type="search" name="q" minLength={2} required aria-label="Search everything" placeholder="Search everything" title="Press / to search" autoComplete="off" /></form>}<ul className="grid gap-0.5 py-3">{ITEMS.filter(([, , , p]) => p === "" || p.split(" ").some((x) => permissions.includes(x))).map(([h, l, I]) => { const on = h ? path.startsWith(`/admin${h}`) : path === "/admin"; return <li key={h}><Link href={h === "/customers" && !permissions.includes("customers.read") ? "/admin/customers/support" : h === "/logs" && !permissions.includes("system.read") ? "/admin/logs/sign-ins" : `/admin${h}`} aria-current={on ? "page" : undefined} className={`${link} ${on ? "bg-brand text-white" : "hover:bg-brand-tint"}`}><I size={18} aria-hidden />{l}</Link></li>; })}</ul>
      <div className="border-t border-line py-3"><Link href="/dashboard" className={`${link} text-muted hover:bg-brand-tint`}><ArrowLeft size={18} aria-hidden />Back to my products</Link>{children}</div></nav></>;
}
/** Tabs inside one section. */
export function Tabs({ items }: { items: [string, string][] }) {
  const path = usePathname();
  return <nav aria-label="Section" className="mb-6 flex gap-1 overflow-x-auto border-b border-line">{items.map(([h, l]) => <Link key={h} href={h} aria-current={path === h ? "page" : undefined} className={`-mb-px shrink-0 border-b-2 px-3 py-2.5 text-[15px] font-medium ${path === h ? "border-brand text-brand" : "border-transparent text-muted hover:text-ink"}`}>{l}</Link>)}</nav>;
}
export const ExtractionTabs = () => <Tabs items={[["/admin/extraction", "Performance"], ["/admin/extraction/errors", "Retrieval errors"], ["/admin/extraction/prices", "Prices to review"], ["/admin/extraction/matches", "Product matches"]]} />;
export const LogTabs = ({ system, security }: { system: boolean; security: boolean }) => <Tabs items={[...(system ? [["/admin/logs", "App errors"]] : []), ...(security ? [["/admin/logs/sign-ins", "Sign-ins"], ["/admin/logs/changes", "Data changes"]] : []), ...(system ? [["/admin/logs/database", "Database"], ["/admin/logs/releases", "Releases"]] : [])] as [string, string][]} />;
