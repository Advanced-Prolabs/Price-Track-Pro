"use server";
import { cookies } from "next/headers";
import { z } from "zod";
import type { FormState } from "@/components/client";
import { APP_URL } from "@/lib/env";
import { friendly } from "@/lib/format";
import { safeNext } from "@/lib/next-path";
import { needsSecondStep } from "@/lib/session";
import { supabase } from "@/lib/supabase/server";
import { VIEW_COOKIE } from "@/lib/viewing";

const email = z.email("Enter a valid email address.").max(254).transform((v) => v.trim().toLowerCase());
const password = z.string().min(10, "Use at least 10 characters for your password.").max(72, "Use 72 characters or fewer.");
const bad = (e: z.ZodError): FormState => ({ message: e.issues[0]?.message ?? "Check the form and try again." });

export async function register(_: FormState, f: FormData): Promise<FormState> {
  const p = z.object({ email, password, name: z.string().trim().max(80) }).safeParse({ email: f.get("email"), password: f.get("password"), name: f.get("name") ?? "" });
  if (!p.success) return bad(p.error);
  if (f.get("accept") !== "on") return { message: "Accept the terms and privacy policy to create an account." };
  const db = await supabase();
  const { data: legal } = await db.rpc("current_legal_versions");
  const { error } = await db.auth.signUp({ email: p.data.email, password: p.data.password, options: { emailRedirectTo: `${APP_URL}/auth/confirm?next=/welcome`, data: { display_name: p.data.name, terms_version: legal?.terms, privacy_version: legal?.privacy } } });
  if (error?.code === "weak_password") return { message: "That password is too easy to guess. Choose a longer one." };
  if (error?.status === 429) return { message: "Too many tries. Wait a few minutes and try again." };
  if (error) return { message: "We couldn't create the account. Try again in a few minutes." };
  // The same answer whether or not the address is already registered.
  return { ok: true, message: `Check ${p.data.email} for a link to confirm your address. If you already have an account, sign in instead.` };
}
export async function login(_: FormState, f: FormData): Promise<FormState> {
  (await cookies()).delete(VIEW_COOKIE);
  const db = await supabase();
  const { data, error } = await db.auth.signInWithPassword({ email: String(f.get("email") ?? "").trim().toLowerCase(), password: String(f.get("password") ?? "") });
  if (error?.code === "email_not_confirmed") return { message: "Confirm your email address first. The link is in the message we sent you." };
  if (error?.status === 429) return { message: "Too many tries. Wait a few minutes and try again." };
  if (error) return { message: "That email address and password don't match an account." };
  const next = safeNext(String(f.get("next") ?? ""));
  return { ok: true, to: data.user && (await needsSecondStep(db, data.user)) ? `/mfa?next=${encodeURIComponent(next)}` : next };
}
export async function verifyMfa(_: FormState, f: FormData): Promise<FormState> {
  const db = await supabase();
  const factor = (await db.auth.mfa.listFactors()).data?.totp[0];
  if (!factor) return { ok: true, to: "/dashboard" };
  const { error } = await db.auth.mfa.challengeAndVerify({ factorId: factor.id, code: String(f.get("code") ?? "").replace(/\s/g, "") });
  return error ? { message: "That code isn't right. Enter the newest code from your app." } : { ok: true, to: safeNext(String(f.get("next") ?? "")) };
}
export async function logout() { (await cookies()).delete(VIEW_COOKIE); await (await supabase()).auth.signOut(); const { redirect } = await import("next/navigation"); redirect("/login"); }
export async function forgot(_: FormState, f: FormData): Promise<FormState> {
  const p = email.safeParse(f.get("email")); if (!p.success) return bad(p.error);
  await (await supabase()).auth.resetPasswordForEmail(p.data, { redirectTo: `${APP_URL}/auth/confirm?next=/reset` });
  return { ok: true, message: "If that address has an account, a link to choose a new password is on its way." };
}
export async function reset(_: FormState, f: FormData): Promise<FormState> {
  const p = password.safeParse(f.get("password")); if (!p.success) return bad(p.error);
  const { error } = await (await supabase()).auth.updateUser({ password: p.data });
  if (error?.code === "insufficient_aal") return { ok: true, to: "/mfa?next=/reset" };
  if (error?.code === "same_password") return { message: "Choose a password you haven't used here before." };
  return error ? { message: "This link has expired. Ask for a new one." } : { ok: true, to: "/dashboard" };
}
export async function startTrial(_: FormState, f: FormData): Promise<FormState> {
  const db = await supabase();
  if (f.get("accept") === "on") await db.rpc("accept_legal");
  const { error } = await db.rpc("activate_trial");
  return error ? { message: friendly(error.message) } : { ok: true, to: "/products/add" };
}
export async function acceptLegal(_: FormState, f: FormData): Promise<FormState> {
  if (f.get("accept") !== "on") return { message: "Tick the box to accept and continue." };
  const { error } = await (await supabase()).rpc("accept_legal"); return error ? { message: friendly(error.message) } : { ok: true, to: "/dashboard" };
}
/** Works signed out. The token in the link says who is asking. */
export async function unsubscribe(_: FormState, f: FormData): Promise<FormState> {
  const { data, error } = await (await supabase()).rpc("unsubscribe", { p_token: String(f.get("t")), p_kind: String(f.get("k")) });
  return error || !data ? { message: "This link isn't complete. Copy the whole link from the message, or change this in Account settings." } : { ok: true, message: "Done. You won't get these messages any more." };
}
