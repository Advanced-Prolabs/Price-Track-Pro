import type { Metadata } from "next";
import Link from "next/link";
import { askSupport } from "@/actions/account";
import { ActionForm, Submit } from "@/components/client";
import { Badge, Card, Field, PageHead } from "@/components/ui";
import { date } from "@/lib/format";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Help and support" };
export default async function Support() {
  const { db, user } = await requireUser(); const { data } = await db.from("support_requests").select("id,subject,status,resolution,created_at").eq("user_id", user.id).order("created_at", { ascending: false });
  return <div className="max-w-3xl space-y-6"><PageHead title="Help and support" lead={<>Common questions are answered in <Link href="/help" className="font-medium text-brand underline">Help</Link>.</>} /><Card><h2 className="mb-4 text-lg font-semibold">Send us a message</h2><ActionForm action={askSupport} className="space-y-4"><Field label="What is it about?"><select className="field" name="category">{[["question", "A question"], ["wrong_price", "A wrong price"], ["wrong_match", "A wrong product match"], ["billing", "Billing or a refund"], ["privacy", "My personal information"], ["complaint", "A complaint"], ["other", "Something else"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field><Field label="Subject"><input className="field" name="subject" required minLength={3} maxLength={150} /></Field><Field label="Message"><textarea className="field" name="message" rows={5} required minLength={3} maxLength={5000} /></Field><Submit busy="Sending…">Send message</Submit></ActionForm></Card>
    {!!data?.length && <Card><h2 className="mb-2 text-lg font-semibold">Your messages</h2><ul className="divide-y divide-line/70">{data.map((s) => <li key={s.id} className="py-3"><div className="flex justify-between gap-3"><p className="font-medium">{s.subject}</p><Badge tone={s.status === "resolved" ? "ok" : "wait"}>{s.status === "resolved" ? "Answered" : s.status === "open" ? "Received" : "In progress"}</Badge></div><p className="text-sm text-muted">{date(s.created_at)}</p>{s.resolution && <p className="mt-1">{s.resolution}</p>}</li>)}</ul></Card>}</div>;
}
