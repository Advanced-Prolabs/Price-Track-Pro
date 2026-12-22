import type { Metadata } from "next";
import { logout } from "@/actions/auth";
import { Logo } from "@/components/logo";
import { Button } from "@/components/ui";
import { Done } from "./_components/form";
import { AdminNav } from "./_components/nav";
import { adminSession } from "./_lib/admin";
export const metadata: Metadata = { title: { default: "Administration", template: "%s | Administration" }, robots: { index: false, follow: false } };
export default async function Admin({ children }: { children: React.ReactNode }) {
  const { user, me } = await adminSession();
  return <div className="lg:grid lg:grid-cols-[256px_1fr]">
    <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:bg-card focus:p-3">Skip to content</a>
    <div className="flex flex-wrap items-center justify-between border-b border-line bg-card px-5 py-2 lg:sticky lg:top-0 lg:block lg:h-dvh lg:overflow-y-auto lg:border-b-0 lg:border-r lg:px-4 lg:py-6"><div><Logo href="/admin" /><p className="ml-[38px] text-sm font-medium text-muted">Administration</p></div>
      <AdminNav permissions={me.permissions} locked={me.needs_second_step && me.roles.includes("Super Administrator")}><div className="px-3 pt-2 text-sm"><p className="truncate font-medium">{user.email}</p><p className="text-muted">{me.roles.join(", ")}</p><form action={logout}><Button kind="quiet" className="-ml-4">Sign out</Button></form></div></AdminNav></div>
    <main id="main" className="[&_h1]:[overflow-wrap:anywhere] min-w-0 max-w-[1720px] px-5 pb-20 pt-7 lg:px-9">{children}</main><Done /></div>;
}
