import type { SupabaseClient } from "@supabase/supabase-js";

export interface Business { gst_registered: boolean; is_placeholder: boolean }
/**
 * The business details that staff edit in the admin area. Null while the database does not have them yet.
 * Any other failure throws, because a guess here could put the wrong tax on an invoice.
 */
export async function businessDetails(db: SupabaseClient): Promise<Business | null> {
  const { data, error } = await db.rpc("business_details");
  if (error && error.code !== "PGRST202") throw new Error(`business_details: ${error.message}`);
  return (data as Business | null) ?? null;
}
export const gstRegistered = async (db: SupabaseClient) => (await businessDetails(db))?.gst_registered === true;
/** Real money is taken only by a business whose real details are filled in. */
export const mayCharge = (live: boolean, b: Business | null) => !live || (b !== null && !b.is_placeholder);
