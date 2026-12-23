"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Bell, ChartNoAxesCombined, CircleHelp, CreditCard, LayoutDashboard, RefreshCw, Menu, Package, PlusCircle, Scale, Settings, ShieldCheck, SlidersHorizontal, X } from "lucide-react";
const ITEMS = [["/dashboard", "Dashboard", LayoutDashboard], ["/products", "My products", Package], ["/products/add", "Add product", PlusCircle], ["/refresh", "Refresh prices", RefreshCw], ["/compare", "Price comparisons", Scale], ["/history", "Historical prices", ChartNoAxesCombined], ["/alerts", "Alerts", SlidersHorizontal], ["/notifications", "Notifications", Bell], ["/subscription", "Subscription", CreditCard], ["/settings", "Account settings", Settings], ["/support", "Help and support", CircleHelp]] as const;
export function Nav({ unread, admin, children }: { unread: number; admin: boolean; children: React.ReactNode }) {
  const path = usePathname(), [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  const active = (h: string) => h === "/products" ? path === h || (path.startsWith("/products/") && path !== "/products/add") : path === h || path.startsWith(`${h}/`);
  return <><button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="nav" className="grid size-11 place-items-center rounded-lg hover:bg-brand-tint lg:hidden"><span className="sr-only">{open ? "Close menu" : "Open menu"}</span>{open ? <X /> : <Menu />}</button>
    <nav id="nav" aria-label="Main" className={`${open ? "block" : "hidden"} w-full lg:block`}><ul className="grid gap-0.5 py-3 lg:py-6">{[...ITEMS, ...(admin ? [["/admin", "Administration", ShieldCheck] as const] : [])].map(([h, l, I]) => <li key={h}><Link href={h} aria-current={active(h) ? "page" : undefined} className={`flex min-h-11 items-center gap-3 rounded-lg px-3 text-[15px] font-medium ${active(h) ? "bg-brand text-white" : "hover:bg-brand-tint"}`}><I size={18} aria-hidden />{l}{h === "/notifications" && unread > 0 && <span className={`num ml-auto rounded-full px-2 text-[13px] ${active(h) ? "bg-white text-brand" : "bg-brand text-white"}`}>{unread}<span className="sr-only"> unread</span></span>}</Link></li>)}</ul>{children}</nav></>;
}
