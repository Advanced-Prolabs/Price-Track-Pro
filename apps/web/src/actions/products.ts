"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { FormState } from "@/components/client";
import { canonicalUrl } from "@ptp/engine";
import { friendly, RULE_TYPES } from "@/lib/format";
import { linkKey } from "@/lib/links";
import { requireUser } from "@/lib/session";

const id = z.uuid();
/** Tracks the page at once. The first look then says what was found. */
export async function trackLink(url: string, variant = "", monitored?: string): Promise<{ id?: string; message?: string; closed?: string }> {
  const { db, user } = await requireUser(), clean = url.trim(), full = /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
  let page: string; try { page = canonicalUrl(full, variant).url; } catch { return { message: friendly("bad_url") }; }
  const [{ data: store }, { data: waiting }] = await Promise.all([db.rpc("store_check", { p_url: page }), db.from("url_previews").select("id,url,variant_key,monitored_id").eq("user_id", user.id).eq("status", "pending").eq("track", true).order("created_at", { ascending: false }).limit(50)]);
  const known = store as { open: boolean; store: string | null } | null;
  if (known?.open === false) return { closed: known.store ?? new URL(page).hostname.replace(/^www\./, "") };
  // The same link pasted again joins the look that is already waiting.
  const same = waiting?.find((w) => linkKey(w.url, w.variant_key) === linkKey(full, variant) && (w.monitored_id ?? null) === (monitored ?? null)); if (same) return { id: same.id as string };
  const { data, error } = await db.rpc("track_link", { p_url: full, p_variant: variant.slice(0, 300), p_monitored: id.safeParse(monitored).success ? monitored : null });
  return error ? { message: friendly(error.message) } : { id: data as string };
}
export async function trackAlternative(_: FormState, f: FormData): Promise<FormState> {
  const r = await trackLink(String(f.get("url") ?? ""), "", id.parse(f.get("id"))); if (!r.id) return { message: r.closed ? `${r.closed} doesn't allow automatic price checks.` : r.message };
  revalidatePath("/", "layout"); return { ok: true, message: "Added. The price appears here once we've read the page." };
}
export async function dismissLink(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); return run("/dashboard", db.rpc("dismiss_link", { p_preview: id.parse(f.get("id")) }), "Removed.");
}

const run = async (page: string, q: PromiseLike<{ error: { message: string } | null }>, ok: string): Promise<FormState> => { const { error } = await q; if (error) return { message: friendly(error.message) }; revalidatePath(page); return { ok: true, message: ok }; };
export async function updateProduct(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const m = id.parse(f.get("id"));
  const p = z.object({ name: z.string().trim().min(1).max(200), interval_minutes: z.coerce.number().int().min(5).max(43200) }).safeParse({ name: f.get("name"), interval_minutes: f.get("interval") });
  return p.success ? run(`/products/${m}`, db.from("monitored_products").update(p.data).eq("id", m), "Saved.") : { message: "Give the product a name." };
}
export async function setProductStatus(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const m = id.parse(f.get("id")), status = f.get("status") === "paused" ? "paused" : "active";
  return run(`/products/${m}`, db.from("monitored_products").update({ status }).eq("id", m), status === "paused" ? "Tracking paused." : "Tracking again.");
}
export async function deleteProduct(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const { error } = await db.from("monitored_products").delete().eq("id", id.parse(f.get("id")));
  if (error) return { message: friendly(error.message) }; revalidatePath("/", "layout"); redirect("/products");
}
export async function removeListing(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const m = id.parse(f.get("id")), l = id.parse(f.get("listing"));
  const r = await db.from("monitoring_rules").delete().eq("monitored_product_id", m).eq("listing_id", l); if (r.error) return { message: friendly(r.error.message) };
  return run(`/products/${m}`, db.from("monitored_listings").delete().eq("monitored_product_id", m).eq("listing_id", l), "Store removed.");
}
/** Searches again now for a page that we can't read. The answer appears on the page by itself. */
export async function researchPrice(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser();
  return run(`/products/${id.parse(f.get("id"))}`, db.rpc("research_price", { p_listing: id.parse(f.get("listing")) }), "We're searching now. The result appears here in about a minute.");
}
export async function reportMatch(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser();
  return run(`/products/${id.parse(f.get("id"))}`, db.rpc("report_wrong_match", { p_listing: id.parse(f.get("listing")), p_note: String(f.get("note") ?? "").slice(0, 1000) }), "Thanks. Our team will check this match.");
}
export async function addRule(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const m = id.parse(f.get("id"));
  const t = RULE_TYPES.find((x) => x.value === f.get("type")); if (!t) return { message: "Choose an alert type." };
  const n = Number(String(f.get("amount") ?? "").replace(/[$,%\s]/g, ""));
  if (t.needs && !(n > 0 && n < 10_000_000)) return { message: t.needs === "cents" ? "Enter a price, such as 899." : "Enter a percentage, such as 10." };
  if (t.needs === "pct" && n > 1000) return { message: "Enter a percentage, such as 10." };
  const channels = ["in_app", ...["email", "sms"].filter((c) => f.get(c) === "on")];
  const listing = String(f.get("listing") ?? ""); const scope = id.safeParse(listing).success ? "listing" : ["any", "cheapest", "all"].includes(listing) ? listing : "any";
  if (t.value === "cheapest_retailer" && scope !== "listing") return { message: "Choose which store to watch for this alert." };
  return run(`/products/${m}`, db.from("monitoring_rules").insert({
    monitored_product_id: m, type: t.value, scope, listing_id: scope === "listing" ? listing : null, threshold_cents: t.needs === "cents" ? Math.round(n * 100) : null, threshold_pct: t.needs === "pct" ? n : null,
    baseline: f.get("baseline") === "start" ? "start" : "previous", channels,
  }), "Alert added.");
}
export async function changeRule(_: FormState, f: FormData): Promise<FormState> {
  const { db } = await requireUser(); const m = id.parse(f.get("id")), r = id.parse(f.get("rule")), op = f.get("op");
  const q = db.from("monitoring_rules");
  if (op === "delete") return run(`/products/${m}`, q.delete().eq("id", r), "Alert deleted.");
  if (op === "week") return run(`/products/${m}`, q.update({ status: "suspended", suspended_until: new Date(Date.now() + 7 * 864e5).toISOString() }).eq("id", r), "Alert off for 7 days.");
  return run(`/products/${m}`, q.update({ status: op === "pause" ? "paused" : "active", suspended_until: null }).eq("id", r), op === "pause" ? "Alert paused." : "Alert on.");
}
