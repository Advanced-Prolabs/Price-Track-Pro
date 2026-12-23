"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { FormState } from "@/components/client";
import { friendly, RULE_TYPES } from "@/lib/format";
import { requireUser } from "@/lib/session";

const id = z.uuid();
/** Tracks the page at once. The first look then says what was found. */
export async function trackLink(url: string, variant = "", monitored?: string): Promise<{ id?: string; message?: string }> {
  const { db } = await requireUser(), clean = url.trim();
  const { data, error } = await db.rpc("track_link", { p_url: /^https?:\/\//i.test(clean) ? clean : `https://${clean}`, p_variant: variant.slice(0, 300), p_monitored: id.safeParse(monitored).success ? monitored : null });
  return error ? { message: friendly(error.message) } : { id: data as string };
}
export async function trackAlternative(_: FormState, f: FormData): Promise<FormState> {
  const r = await trackLink(String(f.get("url") ?? ""), "", id.parse(f.get("id"))); if (!r.id) return { message: r.message };
  revalidatePath("/", "layout"); return { ok: true, message: "We're opening that page now. It appears here in about a minute." };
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
