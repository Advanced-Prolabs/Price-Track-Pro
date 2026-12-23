"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getDomain } from "tldts";
import { z } from "zod";
import { parseOwnVisit, type OwnVisit } from "@ptp/engine/visit";
import { adminSession } from "@/app/(admin)/admin/_lib/admin";
import { adminError, cents, sydneyToIso } from "@/app/(admin)/admin/_lib/text";
import type { FormState } from "@/components/client";

/** Each change is one database function, which checks the permission, makes the change and writes the audit record together. */
async function call<T = unknown>(fn: string, args: object): Promise<{ data: T; message?: undefined } | { message: string }> {
  const { db } = await adminSession(); const { data, error } = await db.rpc(fn, args);
  if (error) return { message: adminError(error.message) };
  revalidatePath("/admin", "layout"); return { data: data as T };
}
const run = async (fn: string, args: object, ok: string): Promise<FormState> => { const r = await call(fn, args); return r.message !== undefined ? { message: r.message } : { ok: true, message: ok }; };
const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const id = (f: FormData, k = "id") => { const r = z.uuid().safeParse(f.get(k)); if (!r.success) throw new Error("bad id"); return r.data; };
const maybe = (f: FormData, k: string) => (s(f, k) ? id(f, k) : null);
const int = (f: FormData, k: string) => (/^\d{1,6}$/.test(s(f, k)) ? Number(s(f, k)) : null);
const why = (f: FormData) => ({ p_reason: s(f, "reason") });

// The review queue
const REVIEW: Record<string, string> = { start: "This is now yours.", resolve: "Marked as done.", dismiss: "Set aside." };
export async function reviewTask(_: FormState, f: FormData) { const a = s(f, "action"); return run("admin_review_task", { p_id: id(f), p_action: a, ...why(f) }, REVIEW[a] ?? "Saved."); }
export async function recordPrice(_: FormState, f: FormData): Promise<FormState> {
  const p_cents = cents(f.get("price")); if (!p_cents) return { message: "Enter a price in dollars, such as 199 or 199.95." };
  const p_seen_at = sydneyToIso(s(f, "seen_at")); if (!p_seen_at) return { message: adminError("bad_time") };
  return run("admin_record_observation", { p_listing: id(f, "listing"), p_cents, p_stock: s(f, "stock") || null, p_seen_at, p_via: s(f, "via"), p_reference: s(f, "reference"), p_same_product: f.get("same") === "on", ...why(f) }, "Price sent to the tracker. It appears within a minute.");
}

// The visible browser
export async function openBrowser(_: FormState, f: FormData): Promise<FormState> {
  const r = await call<string>("admin_open_browser", { p_retailer: maybe(f, "retailer"), p_url: s(f, "url") || null, p_listing: maybe(f, "listing"), p_task: maybe(f, "task"), ...why(f) });
  if (r.message !== undefined) return { message: r.message }; redirect(`/admin/browser/session/${r.data}`);
}
/** One step in the visible browser. It has no form, so it returns the problem in words or null. */
export async function browserStep(session: string, kind: string, x = 0, y = 0): Promise<string | null> {
  const { db } = await adminSession(); const { error } = await db.rpc("admin_browser_action", { p_session: z.uuid().parse(session), p_kind: String(kind), p_x: Math.round(Number(x)) || 0, p_y: Math.round(Number(y)) || 0 });
  return error ? adminError(error.message) : null;
}
export async function confirmPage(_: FormState, f: FormData): Promise<FormState> {
  const p_cents = cents(f.get("price")); if (!p_cents) return { message: "Enter the price you can see, such as 199 or 199.95." };
  return run("admin_confirm_page", { p_session: id(f), p_cents, p_record: f.get("record") === "on", p_rule: f.get("rule") === "on", ...why(f) }, "Saved. The page is now a test page for this store.");
}

// Looking inside one page
export async function startDiagnosis(_: FormState, f: FormData): Promise<FormState> {
  const w = s(f, "window"), r = await call<string>("admin_start_diagnosis", { p_url: s(f, "url") || null, p_listing: maybe(f, "listing"), p_visible: w === "visible" ? true : w === "hidden" ? false : null, ...why(f) });
  if (r.message !== undefined) return { message: r.message }; redirect(`/admin/browser/diagnose/${r.data}`);
}
/** Takes a visit that a person measured in their own browser. It is checked again here, so nothing but the cleaned list can be saved. */
export async function attachVisit(diagnosis: string, visit: string | null): Promise<string | null> {
  let p_visit: OwnVisit | null = null;
  if (visit !== null) { try { p_visit = visit.length < 400_000 ? parseOwnVisit(JSON.parse(visit)) : null; } catch { /* reported below */ } if (!p_visit) return "Nothing useful was found to add."; }
  return (await call("admin_attach_visit", { p_id: z.uuid().parse(diagnosis), p_visit })).message ?? null;
}
export async function suggestRules(_: FormState, f: FormData): Promise<FormState> { return run("admin_diagnosis_rules", { p_id: id(f), ...why(f) }, "Suggested. It is being tested on other products of this store."); }

// Stores and their rules
export async function studyStore(_: FormState, f: FormData): Promise<FormState> {
  const url = s(f, "url"); let domain: string | null = null; try { domain = new URL(url).protocol === "https:" ? getDomain(url) : null; } catch { /* reported below */ }
  if (!domain) return { message: "Enter the full address of one product page, starting with https://" };
  return run("admin_start_discovery", { p_url: url, p_domain: domain, ...why(f) }, "The store will be studied in the next few minutes.");
}
export async function changeVersion(_: FormState, f: FormData): Promise<FormState> {
  const a = s(f, "action"), p_urls = s(f, "urls") ? s(f, "urls").split(/\s+/).filter(Boolean).slice(0, 6) : null, r = await call<number>("admin_adapter_version", { p_id: id(f), p_action: a, p_urls, ...why(f) });
  if (r.message !== undefined) return { message: r.message };
  return { ok: true, message: a === "test" ? `${r.data} ${r.data === 1 ? "test" : "tests"} queued.` : a === "activate" ? "This version is now in use." : "Version rejected." };
}
export async function rollBack(_: FormState, f: FormData): Promise<FormState> { const r = await call<number>("admin_rollback_adapter", { p_retailer: id(f), ...why(f) }); return r.message !== undefined ? { message: r.message } : { ok: true, message: r.data ? `Version ${r.data} is in use again.` : "Saved rules are off. The built-in ones are used." }; }

// Scheduling and limits
export async function saveProfile(_: FormState, f: FormData) { const h = Number(s(f, "hours")); return run("admin_save_profile", { p_code: s(f, "code"), p_minutes: h > 0 ? Math.round(h * 60) : null, ...why(f) }, "Interval saved. It applies from each page's next check."); }
export async function savePromotion(_: FormState, f: FormData): Promise<FormState> {
  if (s(f, "action") === "remove") return run("admin_save_promotion", { p_id: id(f), p_name: null, p_retailer: null, p_starts: null, p_ends: null, ...why(f) }, "Sale period removed.");
  const from = sydneyToIso(s(f, "from")), to = sydneyToIso(`${s(f, "to")}T23:59`); if (!from || !to) return { message: adminError("bad_date") };
  return run("admin_save_promotion", { p_id: maybe(f, "id"), p_name: s(f, "name"), p_retailer: maybe(f, "retailer"), p_starts: from, p_ends: to, ...why(f) }, "Sale period saved.");
}
export async function saveBrowserSetting(_: FormState, f: FormData) { const v = s(f, "value"); return run("admin_browser_setting", { p_key: s(f, "key"), p_value: v === "true" ? true : v === "false" ? false : int(f, "value"), ...why(f) }, "Saved."); }
