"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { adminSession } from "@/app/(admin)/admin/_lib/admin";
import { adminError } from "@/app/(admin)/admin/_lib/text";
import type { FormState } from "@/components/client";

async function run(fn: string, args: object, ok: string): Promise<FormState> {
  const { db } = await adminSession(), { error } = await db.rpc(fn, args); if (error) return { message: adminError(error.message) };
  revalidatePath("/admin", "layout"); return { ok: true, message: ok };
}
const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const id = (f: FormData) => z.uuid().parse(f.get("id")), why = (f: FormData) => ({ p_reason: s(f, "reason") });

export async function setAssisted(_: FormState, f: FormData) { const on = s(f, "on") === "true"; return run("admin_set_assisted", { p_retailer: id(f), p_on: on, ...why(f) }, on ? "Customers can capture this store." : "Capture is off for this store."); }
export async function decideProfile(_: FormState, f: FormData) { const a = s(f, "do"); return run("admin_capture_profile", { p_id: id(f), p_action: a, ...why(f) }, a === "approve" ? "Approved. These rules now count fully." : a === "keep" ? "Kept as it is." : a === "suspend" ? "Suspended. The next capture starts new rules." : "Revoked. These rules are never used again."); }
export async function saveCaptureSetting(_: FormState, f: FormData): Promise<FormState> { const v = s(f, "value"); return run("admin_capture_setting", { p_key: s(f, "key"), p_value: v === "true" || v === "false" ? v === "true" : Number(v || NaN), ...why(f) }, "Saved."); }
export async function decideEndpoint(_: FormState, f: FormData): Promise<FormState> {
  const d = s(f, "decision"), mapping = Object.fromEntries([["price", s(f, "price")], ["id", s(f, "sku")], ["gtin", s(f, "gtin")], ["availability", s(f, "stock")], ["unit", s(f, "unit")]].filter(([, v]) => v));
  if (d === "APPROVED_REUSABLE" && f.get("sure") !== "on") return { message: "Confirm that the store allows this, and that you have checked it." };
  return run("admin_capture_endpoint", { p_id: id(f), p_decision: d, p_basis: s(f, "basis"), p_terms_url: s(f, "terms"), p_template: s(f, "template"), p_mapping: mapping, p_daily: Number(s(f, "daily") || 100), ...why(f) }, d === "APPROVED_REUSABLE" ? "Approved. The price checker can now use it, within the daily limit." : "Saved. It isn't used for automatic checks.");
}
