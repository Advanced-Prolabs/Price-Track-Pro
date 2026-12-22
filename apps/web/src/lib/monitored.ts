import type { SupabaseClient } from "@supabase/supabase-js";
import { MONITORED, type Monitored } from "./types";

/** The customer's products with the state of each store page. Until the newest database file is installed, the state is worked out from the last check. */
export async function monitored(db: SupabaseClient, user: string, extra = "", id?: string): Promise<Monitored[]> {
  const ask = (columns: string) => { const q = db.from("monitored_products").select(`${columns}${extra}`).eq("user_id", user); return (id ? q.eq("id", id) : q).order("created_at", { ascending: false }).returns<Monitored[]>(); };
  const r = await ask(MONITORED.replace("next_check_at,", "next_check_at,monitoring_state,")); if (r.data || !/monitoring_state/.test(r.error?.message ?? "")) return r.data ?? [];
  return (await ask(MONITORED)).data ?? [];
}
export interface Alternative { listing_id: string; retailer: string; title: string | null; url: string; current_cents: number; last_confirmed_at: string; certain: boolean }
export const alternatives = async (db: SupabaseClient, m: string) => ((await db.rpc("alternatives", { p_monitored: m })).data ?? []) as Alternative[];
