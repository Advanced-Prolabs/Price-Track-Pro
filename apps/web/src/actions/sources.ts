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
const id = (f: FormData, k = "id") => { const r = z.uuid().safeParse(f.get(k)); if (!r.success) throw new Error("bad id"); return r.data; };
const why = (f: FormData) => ({ p_reason: s(f, "reason") });

export async function storeSwitch(_: FormState, f: FormData) { const on = s(f, "on") === "true"; return run("admin_store_switch", { p_id: id(f), p_on: on, ...why(f) }, on ? "The store is on." : "The store is off. Nothing of ours visits it."); }
export async function setSource(_: FormState, f: FormData) { const on = s(f, "on") === "true"; return run("admin_set_source", { p_retailer: id(f), p_method: s(f, "method"), p_on: on, ...why(f) }, on ? "Turned on." : "Turned off."); }
export async function recordAccess(_: FormState, f: FormData) { return run("admin_record_access", { p_retailer: id(f), p_recurring: s(f, "recurring"), p_note: s(f, "note"), ...why(f) }, "Saved."); }

const FIELDS = ["items", "url", "id", "gtin", "mpn", "title", "brand", "image", "price", "sale_price", "currency", "availability"];
export async function saveDataSource(_: FormState, f: FormData): Promise<FormState> {
  const mapping: Record<string, string> = {};
  for (const line of s(f, "mapping").split(/\r?\n/).filter((l) => l.trim())) { const m = /^\s*([a-z_]+)\s*=\s*(\S.*?)\s*$/.exec(line); if (!m || !FIELDS.includes(m[1]!)) return { message: `This line isn't understood: ${line.trim().slice(0, 80)}` }; mapping[m[1]!] = m[2]!; }
  if (!/^https:\/\//.test(s(f, "url"))) return { message: "The address has to start with https://" };
  if (/[?&](key|api_?key|token|secret|password)=/i.test(s(f, "url"))) return { message: "Leave the key out of the address. Put it on the price tracker as a setting and enter only its name." };
  return run("admin_save_data_source", { p_id: s(f, "id") ? id(f) : null, p: { kind: s(f, "kind"), name: s(f, "name"), retailer_id: s(f, "retailer"), url: s(f, "url"), format: s(f, "format"), mapping, currency: s(f, "currency"), secret_name: s(f, "secret_name"), secret_header: s(f, "secret_header").toLowerCase(), basis: s(f, "basis"), enabled: f.get("enabled") === "on", refresh_minutes: Number(s(f, "refresh")) || 60, daily_limit: Number(s(f, "limit")) || 200, price_per_call_cents: Number(s(f, "cost")) || 0 }, ...why(f) }, "Saved. A feed is loaded within a minute.");
}

export interface KeyState extends FormState { id?: string; key?: string }
const picked = (f: FormData) => f.getAll("store").map((x) => z.uuid().parse(x));
/** The key goes to the page once and is never stored or logged by the website. */
async function supplier(fn: string, args: object, ok: string): Promise<KeyState> {
  const { db } = await adminSession(), { data, error } = await db.rpc(fn, args); if (error) return { message: adminError(error.message) };
  revalidatePath("/admin", "layout"); const d = data as { id: string; key: string | null }; return { ok: true, message: ok, id: d.id, key: d.key ?? undefined };
}
export async function addSupplier(_: KeyState, f: FormData): Promise<KeyState> { const entry = s(f, "entry"); if (entry !== "manual" && entry !== "automated") return { message: adminError("choose_entry") }; return supplier("admin_add_supplier", { p_name: s(f, "name"), p_basis: s(f, "basis"), p_stores: picked(f), p_entry: entry, ...why(f) }, "The connection is made, in test mode."); }
export async function newSupplierKey(_: KeyState, f: FormData) { return supplier("admin_supplier", { p_id: id(f), p_action: "new_key", p_stores: null, ...why(f) }, "The new key works now. The old one stops in 24 hours."); }
const SUPPLIER: Record<string, string> = { live: "Live. Prices they send are now used.", test: "Back in test mode. Nothing they send is recorded.", stores: "Stores saved.", close: "Closed. Their key no longer works." };
export async function changeSupplier(_: FormState, f: FormData): Promise<FormState> { const a = s(f, "action"); if (!SUPPLIER[a]) return { message: adminError("bad_input") }; const { ok, message } = await supplier("admin_supplier", { p_id: id(f), p_action: a, p_stores: a === "stores" ? picked(f) : null, ...why(f) }, SUPPLIER[a]); return { ok, message }; }
export async function supplierAddress(_: FormState, f: FormData) { const url = s(f, "url"); return run("admin_supplier_address", { p_id: id(f), p_url: url, ...why(f) }, url ? "Saved. Send a practice request to try it." : "Cleared. We no longer ask them for prices."); }
export async function practiceAsk(_: FormState, f: FormData) { return run("admin_supplier_practice", { p_id: id(f), ...why(f) }, "Sent. Reload this page in a few seconds to see what they answered."); }
