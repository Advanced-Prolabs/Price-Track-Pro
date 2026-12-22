import type { Metadata } from "next";
import Link from "next/link";
import { markRead } from "@/actions/account";
import { Button, Empty, PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Notifications" };
const D: Record<string, string> = { pending: "waiting to send", sending: "sending", sent: "sent", delivered: "delivered", failed: "not delivered", suppressed: "not sent", unsubscribed: "not sent, turned off" };
export default async function Notifications() {
  const { db, user, profile } = await requireUser(); const { data } = await db.from("notification_events").select("id,title,body,link,read_at,created_at,notification_deliveries(channel,status)").eq("user_id", user.id).order("created_at", { ascending: false }).limit(100);
  return <><PageHead title="Notifications">{data?.some((n) => !n.read_at) && <form action={markRead}><Button kind="secondary">Mark all as read</Button></form>}</PageHead>{data?.length ? <ul className="divide-y divide-line/70 rounded-xl border border-line bg-card">{data.map((n) => <li key={n.id} className="flex gap-3 px-5 py-4"><span aria-hidden className={`mt-2 size-2 shrink-0 rounded-full ${n.read_at ? "bg-line" : "bg-brand"}`} /><div>{!n.read_at && <span className="sr-only">Unread. </span>}<Link href={n.link ?? "#"} className="font-semibold hover:underline">{n.title}</Link><p>{n.body}</p><p className="text-sm text-muted">{dateTime(n.created_at, profile.timezone)}{n.notification_deliveries.map((d) => `. ${d.channel === "sms" ? "SMS" : "Email"} ${D[d.status]}`).join("")}</p></div></li>)}</ul> : <Empty title="Nothing here yet">Price alerts and messages about your account appear here.</Empty>}</>;
}
