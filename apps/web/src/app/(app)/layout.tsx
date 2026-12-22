import Link from "next/link";
import { redirect } from "next/navigation";
import { logout } from "@/actions/auth";
import { Logo } from "@/components/logo";
import { Nav } from "@/components/nav";
import { LookOnly, ViewingBar } from "@/components/viewing";
import { Button, Notice } from "@/components/ui";
import { date } from "@/lib/format";
import { requireUser } from "@/lib/session";
export default async function App({ children }: { children: React.ReactNode }) {
  const { db, user, profile, entitlement: e, viewing } = await requireUser();
  const [{ data: legal }, { count }, { count: roles }] = await Promise.all([db.rpc("legal_to_accept"), db.from("notification_events").select("id", { count: "exact", head: true }).eq("user_id", user.id).is("read_at", null), db.from("user_roles").select("role_code", { count: "exact", head: true }).eq("user_id", user.id)]);
  if (!viewing && (legal as string[] | null)?.length) redirect("/accept");
  const left = e ? Math.ceil((new Date(e.ends_at).getTime() - Date.now()) / 864e5) : 0;
  const body = <div className="mx-auto max-w-[1360px] lg:grid lg:grid-cols-[232px_1fr]">
    <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-10 focus:bg-card focus:p-3">Skip to content</a>
    <div className="flex flex-wrap items-center justify-between border-b border-line bg-card px-5 py-2 lg:sticky lg:top-0 lg:block lg:h-dvh lg:overflow-y-auto lg:border-b-0 lg:border-r lg:bg-transparent lg:px-4 lg:py-6"><Logo href="/dashboard" />
      <Nav unread={count ?? 0} admin={!!roles}><div className="border-t border-line px-3 py-4 text-sm"><p className="truncate font-medium">{profile.display_name ?? user.email}</p><p className="text-muted">{e ? (e.source === "owner" ? "Owner, no limits" : e.source === "exempt" ? "Free use, no plan needed" : e.source === "trial" ? `Free trial, ends ${date(e.ends_at)}` : `${e.plan.name} plan`) : "No active plan"}</p>{!viewing && <form action={logout}><Button kind="quiet" className="mt-1 -ml-4">Sign out</Button></form>}</div></Nav></div>
    <main id="main" className="min-w-0 px-5 py-7 lg:px-9">
      {profile.status === "suspended" ? <div className="mb-6"><Notice tone="bad">Your account is suspended and price checks have stopped. <Link href="/support" className="font-semibold underline">Contact support</Link></Notice></div>
        : profile.access_ends_at && new Date(profile.access_ends_at) <= new Date() ? <div className="mb-6"><Notice tone="bad">Your access ended on {date(profile.access_ends_at)} and price checks have stopped. <Link href="/support" className="font-semibold underline">Contact support</Link></Notice></div>
        : !e ? <div className="mb-6"><Notice tone="warn">Price checks are off because you don&apos;t have an active plan. <Link href="/welcome" className="font-semibold underline">Start a trial or choose a plan</Link></Notice></div>
        : e.source === "trial" && left <= 7 ? <div className="mb-6"><Notice tone="warn">Your free trial ends in {left} {left === 1 ? "day" : "days"}. You won&apos;t be charged. <Link href="/subscription" className="font-semibold underline">See plans</Link></Notice></div> : null}
      {viewing ? <LookOnly>{children}</LookOnly> : children}</main></div>;
  return viewing ? <><ViewingBar name={profile.display_name ? `${profile.display_name} (${viewing.email})` : viewing.email} until={new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(viewing.until))} />{body}</> : body;
}
