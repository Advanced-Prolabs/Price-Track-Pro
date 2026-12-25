"use server";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@supabase/supabase-js";
import { normaliseBrand } from "@ptp/engine";
import { z } from "zod";
import { adminSession } from "@/app/(admin)/admin/_lib/admin";
import { adminError, cents, sydneyToIso } from "@/app/(admin)/admin/_lib/text";
import type { FormState } from "@/components/client";
import { cancelProviderSubscription, refundInvoice, resyncSubscription, syncCoupon, syncGstSetting, syncPlanPrice, type Result } from "@/lib/billing/admin";
import { VIEW_COOKIE } from "@/lib/viewing";
import { APP_URL, SUPABASE_KEY, SUPABASE_URL } from "@/lib/env";

/** Each change is one database function, which checks the permission, makes the change and writes the audit record together. */
async function call<T = unknown>(fn: string, args: object): Promise<{ data: T; message?: undefined } | { message: string }> {
  const { db } = await adminSession(); const { data, error } = await db.rpc(fn, args);
  // The website can be newer than the database for a while.
  if (error?.code === "PGRST202") return { message: "The database needs its newest update first. Run the latest database file in Supabase, then try again." };
  if (error) return { message: adminError(error.message) };
  revalidatePath("/admin", "layout"); return { data: data as T };
}
const run = async (fn: string, args: object, ok: string): Promise<FormState> => { const r = await call(fn, args); return r.message !== undefined ? { message: r.message } : { ok: true, message: ok }; };
const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const id = (f: FormData, k = "id") => { const r = z.uuid().safeParse(f.get(k)); if (!r.success) throw new Error("bad id"); return r.data; };
const maybe = (f: FormData, k: string) => (s(f, k) ? id(f, k) : null);
const int = (f: FormData, k: string) => (/^\d{1,9}$/.test(s(f, k)) ? Number(s(f, k)) : null);
const on = (f: FormData, k: string) => f.get(k) === "on";
const reason = (f: FormData) => ({ p_reason: s(f, "reason") });
/** The change is saved here either way. The payment provider's answer is reported as it is. */
const withProvider = (r: Result, done: string, not: string): FormState => (r.ok ? { ok: true, message: done } : { message: `${not} ${r.message}` });

// Customers
export async function setAccountStatus(_: FormState, f: FormData) { const v = s(f, "status"); return run("admin_set_account_status", { p_user: id(f), p_status: v, ...reason(f) }, v === "suspended" ? "Account suspended." : "Account reinstated."); }
export async function resetAccess(_: FormState, f: FormData): Promise<FormState> {
  const p_action = s(f, "action"), r = await call<string>("admin_reset_access", { p_user: id(f), p_action, ...reason(f) });
  if (r.message !== undefined) return { message: r.message };
  if (p_action !== "password_link") return { ok: true, message: p_action === "sign_out" ? "Signed out everywhere." : "Two-step sign-in removed." };
  // Supabase sends its own email with a link that works in the customer's browser. Staff never see the link. No session is kept here.
  const { error } = await createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } }).auth.resetPasswordForEmail(r.data, { redirectTo: `${APP_URL}/auth/confirm?next=/reset` });
  return error ? { message: "The email couldn't be sent. Wait a minute and try again, and check the email settings in Supabase if it keeps happening." } : { ok: true, message: "The reset link is on its way." };
}
const ACCESS: Record<string, string> = { new_password: "They will choose a new password at the next sign-in.", require_two_step: "Two-step sign-in is now required.", stop_requiring_two_step: "Two-step sign-in is optional again.", lock: "Account locked.", unlock: "Account unlocked.", end_date: "End date saved.", trial_end: "Trial end date saved.", confirm_email: "Email address confirmed.", change_email: "Email address changed.", rename: "Name saved." };
export async function changeAccess(_: FormState, f: FormData): Promise<FormState> {
  const p_action = s(f, "action"), raw = s(f, "value"), day = p_action === "end_date" || p_action === "trial_end";
  // A date means the end of that day in Sydney.
  const p_value = day && raw ? sydneyToIso(`${raw}T23:59`) : raw; if (day && raw && !p_value) return { message: adminError("bad_date") };
  return run("admin_account_access", { p_user: id(f), p_action, p_value, ...reason(f) }, ACCESS[p_action] ?? "Saved.");
}
export async function viewAsUser(_: FormState, f: FormData): Promise<FormState> {
  const user = id(f), r = await call("admin_view_as", { p_user: user, ...reason(f) }); if (r.message !== undefined) return { message: r.message };
  (await cookies()).set(VIEW_COOKIE, user, { httpOnly: true, sameSite: "lax", secure: APP_URL.startsWith("https:"), path: "/", maxAge: 3600 }); redirect("/dashboard");
}
/** The end of the chosen day in Sydney. */
const lastDay = (f: FormData) => sydneyToIso(`${s(f, "until")}T23:59`);
export async function createUser(_: FormState, f: FormData): Promise<FormState> {
  const access = s(f, "access"), r = await call<string>("admin_create_user", { p_email: s(f, "email"), p_name: s(f, "name"), p_password: String(f.get("password") ?? ""), p_must_change: on(f, "must_change"), p_access: access, p_plan: access === "plan" ? maybe(f, "plan") : null, p_until: access === "plan" ? lastDay(f) : null, p_days: access === "trial" ? int(f, "days") : null, p_reason: "Added from the admin area" });
  if (r.message !== undefined) return { message: r.message }; redirect(`/admin/customers/${r.data}?added=1`);
}
export async function setPassword(_: FormState, f: FormData) { return run("admin_set_password", { p_user: id(f), p_password: String(f.get("password") ?? ""), p_must_change: on(f, "must_change"), ...reason(f) }, "Password set. Give it to them privately."); }
export async function setExemption(_: FormState, f: FormData) { const v = s(f, "exempt") === "true"; return run("admin_set_plan_exemption", { p_user: id(f), p_exempt: v, ...reason(f) }, v ? "They no longer need a plan." : "They need a plan again."); }
export async function deleteCustomer(_: FormState, f: FormData): Promise<FormState> { const r = await call("admin_delete_customer", { p_user: id(f), p_email: s(f, "email"), ...reason(f) }); if (r.message !== undefined) return { message: r.message }; redirect("/admin/customers?deleted=1"); }
export async function changeTracked(_: FormState, f: FormData) { const v = s(f, "action"); return run("admin_tracked_product", { p_id: id(f), p_action: v, ...reason(f) }, v === "remove" ? "Product removed." : v === "pause" ? "Tracking paused." : "Tracking resumed."); }
export async function changeTrial(_: FormState, f: FormData) { return run("admin_trial", { p_user: id(f), p_action: s(f, "action"), p_days: int(f, "days"), ...reason(f) }, "Trial updated."); }
export async function grantPlan(_: FormState, f: FormData): Promise<FormState> {
  const start = sydneyToIso(s(f, "until")); if (!start) return { message: "Choose the last day." };
  return run("admin_grant_plan", { p_user: id(f), p_plan: id(f, "plan"), p_until: new Date(Date.parse(start) + 864e5 - 1000).toISOString(), ...reason(f) }, "Plan granted.");
}
export async function endGrant(_: FormState, f: FormData) { return run("admin_end_grant", { p_user: id(f), ...reason(f) }, "Granted plan ended."); }
export async function updateSupport(_: FormState, f: FormData) { return run("admin_update_support", { p_id: id(f), p_status: s(f, "status"), p_take: on(f, "take"), p_answer: s(f, "answer") }, "Request updated."); }

// Plans, coupons and payments
export async function savePlan(_: FormState, f: FormData): Promise<FormState> {
  const p_id = maybe(f, "id"), price = cents(f.get("price")); if (price === null) return { message: "Enter a price in dollars, such as 9.99." };
  const apart = int(f, "minutes"); if (!apart || apart < 5) return { message: "Enter how many minutes apart checks can be, from 5." };
  const r = await call<string>("admin_save_plan", { p_id, p: { code: s(f, "code"), name: s(f, "name"), description: s(f, "description"), price_cents: price, billing_interval: s(f, "billing_interval") || null, max_products: int(f, "max_products"), max_listings_per_product: int(f, "max_listings"), min_interval_minutes: apart, sms_per_month: int(f, "sms"), history_days: int(f, "history_days"),
    features: ["comparison", "advanced_rules", "priority"].filter((x) => on(f, x)), is_public: on(f, "is_public"), sort_order: int(f, "sort_order") }, ...reason(f) });
  if (r.message !== undefined) return { message: r.message };
  return price === 0 ? { ok: true, message: "Plan saved." } : withProvider(await syncPlanPrice(r.data), "Plan saved.", "The plan is saved, but its price didn't reach the payment provider.");
}
/** Copies existing records to or from the payment provider. Nothing is decided here, so there is no audit record, but the permission still applies. */
async function resync(fn: (id: string) => Promise<Result>, f: FormData, done: string, not: string): Promise<FormState> {
  const { me } = await adminSession(); if (!me.permissions.includes("billing.write")) return { message: adminError("forbidden") };
  const r = withProvider(await fn(id(f)), done, not); revalidatePath("/admin", "layout"); return r;
}
export async function resyncPlan(_: FormState, f: FormData) { return resync(syncPlanPrice, f, "Price sent to the payment provider.", "The price wasn't sent."); }
export async function resyncPaid(_: FormState, f: FormData) { return resync(resyncSubscription, f, "Plan refreshed.", "The plan wasn't refreshed."); }
export async function createCoupon(_: FormState, f: FormData): Promise<FormState> {
  const pct = s(f, "type") === "percent", amount = pct ? int(f, "amount") : cents(f.get("amount")); if (!amount) return { message: "Enter the discount." };
  const r = await call<string>("admin_create_coupon", { p: { code: s(f, "code"), percent_off: pct ? amount : null, amount_off_cents: pct ? null : amount, duration_months: int(f, "months"), max_redemptions: int(f, "max"), expires_at: s(f, "expires") ? sydneyToIso(s(f, "expires")) : null }, ...reason(f) });
  return r.message !== undefined ? { message: r.message } : withProvider(await syncCoupon(r.data), "Coupon created.", "The coupon is saved, but it didn't reach the payment provider, so it can't be used yet.");
}
export async function setCoupon(_: FormState, f: FormData): Promise<FormState> { const c = id(f), r = await call("admin_set_coupon_active", { p_id: c, p_active: s(f, "active") === "true", ...reason(f) }); return r.message !== undefined ? { message: r.message } : withProvider(await syncCoupon(c), "Coupon updated.", "The change is saved here, but it didn't reach the payment provider."); }
export async function refund(_: FormState, f: FormData): Promise<FormState> {
  const invoiceId = id(f), amountCents = cents(f.get("amount")); if (!amountCents) return { message: "Enter the amount to refund, such as 9.99." };
  const r = await call<string>("admin_request_refund", { p_invoice: invoiceId, p_cents: amountCents, ...reason(f) });
  return r.message !== undefined ? { message: r.message } : withProvider(await refundInvoice({ invoiceId, amountCents, reason: s(f, "reason"), idempotencyKey: r.data }), "Refund sent. The invoice updates when the payment provider confirms it.", "No refund was made.");
}
export async function cancelPaid(_: FormState, f: FormData): Promise<FormState> {
  const subscriptionId = id(f), atPeriodEnd = s(f, "when") !== "now"; const r = await call("admin_request_cancel", { p_subscription: subscriptionId, p_at_period_end: atPeriodEnd, ...reason(f) });
  return r.message !== undefined ? { message: r.message } : withProvider(await cancelProviderSubscription({ subscriptionId, atPeriodEnd }), "Cancellation sent.", "The plan was not cancelled.");
}

// Stores, checks and prices
export async function saveRetailer(_: FormState, f: FormData) {
  return run("admin_update_retailer", { p_id: id(f), p: { access: s(f, "access"), enabled: on(f, "enabled"), allow_browser: on(f, "allow_browser"), allow_shared_history: on(f, "allow_shared_history"), min_interval_minutes: int(f, "minutes"), cooldown_hours: int(f, "cooldown"), max_concurrency: int(f, "max_concurrency"), min_delay_seconds: int(f, "min_delay"),
    terms_url: s(f, "terms_url"), review_note: s(f, "review_note"), known_issues: s(f, "known_issues"), validated: on(f, "validated") }, ...reason(f) }, "Store updated.");
}
export async function retryJob(_: FormState, f: FormData) { return run("admin_retry_job", { p_job: id(f), ...reason(f) }, "New check queued."); }
export async function cancelJob(_: FormState, f: FormData) { return run("admin_cancel_job", { p_job: id(f), ...reason(f) }, "Check cancelled."); }
export async function retryFailed(_: FormState, f: FormData): Promise<FormState> { const r = await call<number>("admin_retry_failed", { p_retailer: maybe(f, "retailer"), ...reason(f) }); return r.message !== undefined ? { message: r.message } : { ok: true, message: r.data === 1 ? "1 check queued." : `${r.data} checks queued.` }; }
export async function reviewPrice(_: FormState, f: FormData): Promise<FormState> {
  const r = await call<string>("admin_review_price", { p_observation: id(f), p_decision: s(f, "decision"), ...reason(f) }); if (r.message !== undefined) return { message: r.message };
  return { ok: true, message: r.data === "rechecking" ? "Approved. A new check will publish the price and send alerts." : r.data === "published" ? "Approved and published." : "Rejected. The price is not shown to customers." };
}
export async function resolveMatch(_: FormState, f: FormData): Promise<FormState> {
  const p_decision = s(f, "decision"), link = /[0-9a-f]{8}-[0-9a-f-]{27}/i.exec(s(f, "product"))?.[0] ?? null; if (p_decision === "move" && !link) return { message: "Paste the address or id of the right product." };
  return run("admin_resolve_match", { p_listing: id(f), p_review: maybe(f, "review"), p_decision, p_product: link, ...reason(f) }, p_decision === "keep" ? "Match kept." : "Store page moved.");
}
export async function saveProduct(_: FormState, f: FormData) { return run("admin_update_product", { p_id: id(f), p: { ...Object.fromEntries(["name", "brand", "model", "category", "colour", "size"].map((k) => [k, s(f, k)])), brand_key: normaliseBrand(s(f, "brand")) ?? "" }, ...reason(f) }, "Product updated."); }
export async function retryDelivery(_: FormState, f: FormData) { return run("admin_retry_delivery", { p_id: id(f), ...reason(f) }, "Email queued again."); }

// System
export async function saveSetting(_: FormState, f: FormData): Promise<FormState> { const v = s(f, "value"), p_value = v === "true" ? true : v === "false" ? false : int(f, "value"); return p_value === null ? { message: "Enter a whole number." } : run(/^(research|elsewhere)_/.test(s(f, "key")) ? "admin_set_search_setting" : "admin_set_setting", { p_key: s(f, "key"), p_value, ...reason(f) }, "Setting saved."); }
const GST_NOT_SENT = "The payment provider's running plans weren't all updated. Use “Send GST setting again”.";
export async function saveBusiness(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await adminSession(), gst = on(f, "gst_registered"), before = (await db.rpc("business_details")).data as { gst_registered: boolean } | null;
  const r = await call("admin_save_business", { p: { legal_name: s(f, "legal_name"), abn: s(f, "abn"), address: s(f, "address"), state: s(f, "state"), contact_email: s(f, "contact_email"), gst_registered: gst }, ...reason(f) });
  if (r.message !== undefined) return { message: r.message };
  return before?.gst_registered === gst ? { ok: true, message: "Business details saved." } : withProvider(await syncGstSetting(), "Business details saved.", `The details are saved. ${GST_NOT_SENT}`);
}
export async function resendGst(): Promise<FormState> { const { me } = await adminSession(); return !me.needs_second_step && me.permissions.includes("system.write") ? withProvider(await syncGstSetting(), "GST setting sent.", GST_NOT_SENT) : { message: adminError("forbidden") }; }
export async function saveFlag(_: FormState, f: FormData) { return run("admin_set_flag", { p_key: s(f, "key"), p_enabled: s(f, "value") === "true", ...reason(f) }, "Feature updated."); }
export async function recordBackupCheck(_: FormState, f: FormData) { return run("admin_record_backup_check", { p_note: s(f, "reason") }, "Backup check recorded."); }
export async function grantRole(_: FormState, f: FormData) { return run("admin_grant_role", { p_email: s(f, "email"), p_role: s(f, "role"), ...reason(f) }, "Role given."); }
export async function revokeRole(_: FormState, f: FormData) { return run("admin_revoke_role", { p_user: id(f), p_role: s(f, "role"), ...reason(f) }, "Role removed."); }
export async function publishLegal(_: FormState, f: FormData): Promise<FormState> { return on(f, "deployed") ? run("admin_publish_legal", { p_kind: s(f, "kind"), p_version: s(f, "version"), p_lawyer: s(f, "lawyer"), ...reason(f) }, "Version published. Customers will be asked to accept it.") : { message: "Confirm that the matching text is live on the website first." }; }
export async function saveIncident(_: FormState, f: FormData): Promise<FormState> {
  const when = (k: string) => (s(f, k) ? sydneyToIso(s(f, k)) : null);
  return run("admin_save_incident", { p_id: maybe(f, "id"), p: { found_at: when("found_at"), contained_at: when("contained_at"), summary: s(f, "summary"), information_kinds: s(f, "information_kinds"), people_affected: int(f, "people_affected"), outcome: s(f, "outcome") || "assessing", reasoning: s(f, "reasoning"), oaic_notified_at: when("oaic_notified_at"), people_notified_at: when("people_notified_at"), close: on(f, "close") }, ...reason(f) }, "Incident saved.");
}
