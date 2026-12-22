import type { Metadata } from "next";
import { unsubscribe } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
export const metadata: Metadata = { title: "Stop messages", robots: { index: false }, referrer: "no-referrer" };
const NAMES: Record<string, string> = { email_alerts: "price alert emails", email_reminders: "trial reminder emails", sms_alerts: "SMS price alerts" };
// Asks for one press, because mail scanners open every link they see.
export default async function Unsubscribe({ searchParams }: { searchParams: Promise<{ t?: string; k?: string }> }) {
  const { t = "", k = "" } = await searchParams, name = NAMES[k] ?? "these messages";
  return <><h1 className="text-2xl font-bold tracking-tight">Stop {name}?</h1><p className="mt-2 text-muted">You don&apos;t need to sign in. Your account and price history stay as they are.</p><ActionForm action={unsubscribe} className="mt-6"><input type="hidden" name="t" value={t} /><input type="hidden" name="k" value={k} /><Submit busy="Stopping…" className="w-full">Stop {name}</Submit></ActionForm></>;
}
