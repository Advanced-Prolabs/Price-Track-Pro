import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { acceptLegal, logout } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Button } from "@/components/ui";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Our terms have changed" };
const NAMES: Record<string, string> = { terms: "terms and conditions", privacy: "privacy policy", acceptable_use: "acceptable use policy" };
export default async function Accept() {
  const { db } = await requireUser(); const kinds = ((await db.rpc("legal_to_accept")).data ?? []) as string[]; if (!kinds.length) redirect("/dashboard");
  return <><h1 className="text-2xl font-bold tracking-tight">Our terms have changed</h1><p className="mt-2 text-muted">Read what changed and accept it to keep using your account. If you don&apos;t want to, you can sign out and contact us to close your account.</p><ul className="mt-4 list-disc pl-5">{kinds.map((k) => <li key={k}><Link href={`/legal/${k}`} target="_blank" className="font-medium text-brand underline">New {NAMES[k]}</Link></li>)}</ul>
    <ActionForm action={acceptLegal} className="mt-6 space-y-4"><label className="flex gap-3 text-[15px]"><input type="checkbox" name="accept" required className="mt-1 size-4 shrink-0 accent-brand" /><span>I have read and accept the new versions.</span></label><Submit busy="Saving…" className="w-full">Accept and continue</Submit></ActionForm><form action={logout} className="mt-3"><Button kind="quiet" className="w-full">Sign out</Button></form></>;
}
