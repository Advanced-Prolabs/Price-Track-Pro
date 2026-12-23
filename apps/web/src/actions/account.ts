"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { FormState } from "@/components/client";
import { friendly } from "@/lib/format";
import { auMobile } from "@/lib/phone";
import { requireUser } from "@/lib/session";

const done = (e: { message: string } | null, ok: string): FormState => { if (e) return { message: friendly(e.message) }; revalidatePath("/", "layout"); return { ok: true, message: ok }; };
export async function saveProfile(_: FormState, f: FormData): Promise<FormState> {
  const { db, user } = await requireUser(); const tz = String(f.get("timezone"));
  if (!/^Australia\/\w+$/.test(tz)) return { message: "Choose a time zone." };
  return done((await db.from("profiles").update({ display_name: String(f.get("name") ?? "").trim().slice(0, 80) || null, timezone: tz }).eq("id", user.id)).error, "Saved.");
}
export async function savePreferences(_: FormState, f: FormData): Promise<FormState> {
  const { db, user } = await requireUser(); const time = z.union([z.literal(""), z.string().regex(/^\d{2}:\d{2}/)]); const s = time.parse(f.get("quiet_start") ?? ""), e = time.parse(f.get("quiet_end") ?? "");
  if (!!s !== !!e) return { message: "Set both a start and an end for quiet hours, or leave both empty." };
  return done((await db.from("notification_preferences").update({ email_alerts: f.get("email_alerts") === "on", email_reminders: f.get("email_reminders") === "on", quiet_start: s || null, quiet_end: e || null }).eq("user_id", user.id)).error, "Saved.");
}
export async function sendPhoneCode(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const p = auMobile(String(f.get("phone") ?? "")); if (!p) return { message: friendly("bad_phone") };
  return done((await db.rpc("request_phone_code", { p_phone: p })).error, "We've sent a 6-digit code. It works for 10 minutes.");
}
export async function confirmPhone(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const { data, error } = await db.rpc("confirm_phone_code", { p_code: String(f.get("code") ?? "") });
  return error || !data ? { message: "That code is wrong or has expired. Ask for a new one." } : done(null, "Mobile number verified.");
}
export async function setConsent(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const purpose = z.enum(["marketing_email", "marketing_sms", "sms_alerts", "assisted_capture", "capture_on_visit"]).parse(f.get("purpose")); const granted = f.get("granted") === "true";
  return done((await db.rpc("set_consent", { p_purpose: purpose, p_granted: granted, p_wording: String(f.get("wording") ?? "") })).error, granted ? "Turned on." : "Turned off.");
}
export async function deleteAccount(_: FormState, f: FormData): Promise<FormState> {
  const { db, user } = await requireUser();
  if (String(f.get("confirm") ?? "").trim().toLowerCase() !== user.email) return { message: "Type your email address exactly to confirm." };
  const { error } = await db.rpc("delete_my_account"); if (error) return { message: friendly(error.message) };
  await db.auth.signOut({ scope: "local" }); redirect("/?deleted=1");
}
export async function markRead() { const { db, user } = await requireUser(); await db.from("notification_events").update({ read_at: new Date().toISOString() }).eq("user_id", user.id).is("read_at", null); revalidatePath("/", "layout"); }
export async function askSupport(_: FormState, f: FormData): Promise<FormState> {
  const { db, user } = await requireUser();
  const p = z.object({ category: z.enum(["question", "complaint", "billing", "wrong_price", "wrong_match", "privacy", "other"]), subject: z.string().trim().min(3).max(150), message: z.string().trim().min(3).max(5000) }).safeParse(Object.fromEntries(f));
  return p.success ? done((await db.from("support_requests").insert({ ...p.data, user_id: user.id })).error, "Sent. You'll see our answer on this page.") : { message: "Add a subject and a message." };
}
