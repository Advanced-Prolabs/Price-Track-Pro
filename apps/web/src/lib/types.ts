export interface Plan {
  id: string; code: string; name: string; description: string; price_cents: number; currency: string; gst_inclusive: boolean; billing_interval: "month" | "year"; max_products: number;
  max_listings_per_product: number; min_interval_minutes: number; sms_per_month: number; history_days: number; features: string[]; is_trial: boolean; sort_order: number;
}
export interface Entitlement { source: "owner" | "exempt" | "trial" | "subscription"; ends_at: string; plan: Plan; products_used: number; sms_used: number }
export interface Profile { id: string; display_name: string | null; timezone: string; phone_e164: string | null; phone_verified_at: string | null; access_ends_at?: string | null; plan_exempt?: boolean; status: "active" | "suspended" | "closing" }
/** The latest search for a price, and the last price a search found. It may be older than the latest search. */
export interface Research { state: string; at: string; queries?: number; price: { cents: number; original_cents: number | null; stock: string; evidence: string; confidence: number; match: number; at: string; url: string; source: string } | null }
export interface Listing {
  id: string; url: string; variant_label: string | null; title: string | null; product_id: string | null; match_status: string; match_confidence: number; match_basis: string | null; current_cents: number | null; previous_cents: number | null;
  original_cents: number | null; discount_pct: number | null; low_cents: number | null; low_at: string | null; high_cents: number | null; stock: string; last_confirmed_at: string | null; last_checked_at: string | null; first_confirmed_at: string | null;
  last_status: string | null; last_reason: string | null; next_check_at: string | null; monitoring_state?: string; research?: Research | null; elsewhere?: { state?: string; model: string | null } | null; price_changed_at: string | null; retailer: { id: string; name: string } | null;
}
export interface Rule {
  id: string; type: string; scope: string; listing_id: string | null; threshold_cents: number | null; threshold_pct: number | null; baseline: string; channels: string[]; cooldown_hours: number; status: "active" | "paused" | "suspended";
  suspended_until: string | null; last_triggered_at: string | null; monitored_product_id: string;
}
export interface Monitored { id: string; name: string; status: "active" | "paused"; interval_minutes: number; product_id: string | null; created_at: string; monitored_listings: { start_cents: number | null; /** Added by us, because another store can't be read. */ auto?: boolean; listing: Listing }[]; monitoring_rules?: Rule[] }
export const LISTING = "id,url,variant_label,title,product_id,match_status,match_confidence,match_basis,current_cents,previous_cents,original_cents,discount_pct,low_cents,low_at,high_cents,stock,last_confirmed_at,last_checked_at,first_confirmed_at,last_status,last_reason,next_check_at,price_changed_at,retailer:retailers(id,name)";
export const MONITORED = `id,name,status,interval_minutes,product_id,created_at,monitored_listings(start_cents,listing:product_listings(${LISTING}))`;
/** Uses the app without a plan: the owner, and accounts an administrator exempted. */
export const needsNoPlan = (e: Entitlement | null) => e?.source === "owner" || e?.source === "exempt";
