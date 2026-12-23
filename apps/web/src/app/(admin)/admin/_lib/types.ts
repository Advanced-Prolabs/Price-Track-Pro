export interface Worker { worker_id: string; kind: string; version: string | null; started_at: string; last_seen_at: string; online: boolean; stats: { slots?: number; running?: number; done?: number; email?: string | null; sms?: string | null; rss_mb?: number } }
export interface Extraction {
  days: { day: string; read: number; held: number; failed: number; refused: number }[]; avg_ms: number | null; methods: { method: string; runs: number; avg_ms: number; ok: number | null }[]; confidence: { label: string; n: number }[]; reasons: { reason: string; n: number }[];
  queue: { ready: number; waiting: number; running: number; dead_24h: number; oldest_ready_at: string | null; limit: number }; held_open: number; matches_open: number; generic_retailers: number; blocked_retailers: number; workers: Worker[]; slots: number;
}
export interface Commercial {
  mrr_cents: number; subscribers: number; past_due: number; ending: number; granted: number; trials_active: number; cancelled_30d: number; cohort: number; cohort_converted: number; by_plan: { plan: string; subscribers: number }[];
  failed_payments: { id: string; number: string | null; user_id: string | null; total_cents: number; status: string; issued_at: string }[]; months: { month: string; total_cents: number; gst_cents: number; refunded_cents: number; invoices: number }[];
}
export interface Health {
  database: { bytes: number; version: string; connections: number; max_connections: number; tables: { name: string; bytes: number }[] | null }; queue: { ready: number; running: number; stuck: number; oldest_ready_at: string | null; dead_24h: number }; scheduler: { enabled: boolean; last_queued_at: string | null; overdue: number };
  workers: Worker[]; notifications: { channel: string; sent: number; failed: number; late: number }[]; payments: { last_event_at: string | null; unprocessed: number; errors_7d: number }; backup: { last_archived_at: string | null; failed_at: string | null; last_check: { at: string; note: string } | null }; errors: { source: string; at: string; message: string }[];
}
export interface Retailer {
  id: string; name: string; homepage: string | null; is_curated: boolean; known_issues: string | null; domains: string[] | null; listings: number; runs: number; ok: number;
  policy: { access: string; terms_url: string | null; reviewed_at: string | null; review_note: string | null; allow_browser: boolean; allow_shared_history: boolean; min_interval_minutes: number; cooldown_hours?: number; max_concurrency: number; min_delay_seconds: number; blocked_until: string | null; last_request_at: string | null };
  adapter: { adapter_id: string; version: string | null; enabled: boolean; last_validated_at: string | null; last_success_at: string | null; last_failure_at: string | null; last_failure_reason: string | null };
}
export interface CustomerRow { id: string; display_name: string | null; email: string; verified: boolean; status: string; created_at: string; trial_status: string | null; trial_ends_at: string | null; subscription_status: string | null; source: string | null; current_period_end: string | null; plan: string | null; plan_code?: string; products: number }
export interface Invoice { id: string; user_id: string | null; number: string | null; provider_invoice_id: string; status: string; total_cents: number; gst_cents: number; refunded_cents: number; hosted_url: string | null; issued_at: string; paid_at: string | null }
export interface Customer {
  profile: { id: string; display_name: string | null; timezone: string; phone_e164: string | null; phone_verified_at: string | null; status: string; status_reason: string | null; access_ends_at: string | null; plan_exempt?: boolean; created_at: string }; email: string; verified_at: string | null; last_sign_in_at: string | null; two_step: boolean; roles: string[];
  preferences: { email_alerts: boolean; sms_alerts: boolean } | null; trial: { status: string; started_at: string; ends_at: string; risk_flags: string[] } | null; entitlement: { source: string; ends_at: string; plan: string; max_products: number } | null;
  subscriptions: { id: string; plan: string; status: string; source: string; current_period_start: string; current_period_end: string; cancel_at_period_end: boolean }[]; invoices: Invoice[] | null;
  products: { id: string; name: string; status: string; product_id: string | null; interval_minutes: number; created_at: string; rules: number; stores: { retailer: string; cents: number | null; status: string | null }[] }[];
  alerts: { id: string; rule_type: string; price_cents: number | null; previous_cents: number | null; created_at: string; product: string | null; deliveries: string[] }[]; support: { id: string; category: string; subject: string; status: string; created_at: string }[] | null;
  acceptances: { kind: string; version: string; method: string; accepted_at: string }[]; consents: { purpose: string; granted: boolean; wording: string; method: string; created_at: string }[]; history: { action: string; reason: string | null; created_at: string }[];
}
export interface AdminPlan { id: string; code: string; name: string; description: string; price_cents: number; billing_interval: string; max_products: number; max_listings_per_product: number; min_interval_minutes: number; sms_per_month: number; history_days: number; features: string[]; is_trial: boolean; is_public: boolean; sort_order: number; provider_price_id: string | null }
export interface Observation { id: string; listing_id: string; observed_at: string; status: string; amount_cents: number | null; currency: string | null; original_cents: number | null; confidence: number; method: string | null; source_url: string; reason: string | null; stock: string; reviewed_at: string | null; signals: { score?: number; notes?: string[]; penalties?: { reason: string; points: number }[]; signals?: { source: string; points: number }[] }; listing: { id: string; title: string | null; current_cents: number | null; product_id: string | null } | null; retailer: { id: string; name: string } | null; price_validation_results?: { check_name: string; passed: boolean; detail: string | null }[] }
export const OBSERVATION = "id,listing_id,observed_at,status,amount_cents,currency,original_cents,confidence,method,source_url,reason,stock,reviewed_at,signals,listing:product_listings(id,title,current_cents,product_id),retailer:retailers(id,name),price_validation_results(check_name,passed,detail)";
export interface Business { legal_name: string; abn: string; address: string; state: string; contact_email: string; gst_registered: boolean; placeholders: string[]; is_placeholder: boolean; updated_at: string }
export interface Access { locked: boolean; new_password: boolean; two_step_required: boolean; sessions: { created_at: string; last_used_at: string; device: string | null; two_step: boolean }[]; sign_ins: { action: string; created_at: string }[] }
export interface PriceErrors {
  total: number; pages: number; still_failing: number; by_reason: { reason: string; n: number }[]; by_store: { id: string; name: string; n: number; pages: number; main_reason: string; last_at: string; runs: number | null }[];
  rows: { id: string; kind: string; reason: string; attempts: number; finished_at: string; listing_id: string | null; title: string | null; product_id: string | null; url: string | null; retailer_id: string | null; retailer: string | null; http_status: number | null; recovered: boolean; watchers: number }[];
}
export interface DbActivity {
  slow: { query: string; calls: number; mean_ms: number; total_ms: number; rows: number }[] | null; running: { role: string; state: string; seconds: number; waiting_for: string | null; query: string }[]; connections: { role: string; n: number; active: number }[];
  cache_hit: number | null; deadlocks: number; rolled_back: number | null; since: string | null; tables: { name: string; rows: number; dead: number; bytes: number; cleaned_at: string | null }[];
}
