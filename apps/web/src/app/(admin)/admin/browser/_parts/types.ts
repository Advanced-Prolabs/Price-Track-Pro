import type { OwnVisit, VisitReport } from "@ptp/engine/visit";
export interface Candidate { amountCents: number; currency: string | null; kind: string; source: string; evidence: string }
export interface Reader { reader_id: string; started_at: string; last_seen_at: string; online: boolean; stats: { slots?: number; busy?: number; queued?: number; launches?: number; crashes?: number; recycled?: number; pages?: number; failed?: number; busyMs?: number; mb?: number | null; cpuSeconds?: number | null; processes?: number | null; session?: string | null; healthy?: boolean } }
export interface Overview {
  readers: Reader[]; totals: { runs: number; confirmed: number; visits: number; browser_visits: number; browser_ms: number; bytes: number; total_ms: number }; days: { day: string; minutes: number; visits: number }[];
  today_minutes: number; limit_minutes: number; cost_month: number; days_counted: number; active_products: number; tasks: Record<string, number>; support: Record<string, number>; waiting_approval: number;
  session: { id: string; url: string; mine: boolean; status: string; created_at: string } | null; settings: Record<string, number | boolean>;
}
export interface Test { id: string; url: string; labelled: boolean; status: string; cents: number | null; expected_cents: number | null; reason: string | null; method: string | null; confidence: number | null; duration_ms: number | null; finished_at: string | null }
export interface Version { id: string; revision: number; status: string; origin: string; config: Record<string, unknown>; basis: string[]; source_url: string | null; created_at: string; approved_at: string | null; retired_at: string | null; approved_by: string | null; tests: Test[] }
export interface Day { day: string; runs: number; confirmed: number; selector_misses: number; failures: number; restrictions: number; browser_ms: number }
export interface StoreRow {
  id: string; name: string; domain: string | null; known_issues: string | null; support: string; access: string; review_note: string | null; blocked_until: string | null; min_delay_seconds: number; min_interval_minutes: number; enabled: boolean; adapter_id: string; version: string | null; health: string; health_reason: string | null;
  last_success_at: string | null; last_failure_at: string | null; last_failure_reason: string | null; last_validated_at: string | null; prefers_browser: boolean | null; active_revision: number | null; approved_at: string | null; may_visit: boolean; runs: number; confirmed: number; avg_ms: number | null; avg_confidence: number | null;
  selector_misses: number; identity_mismatches: number; currency_mismatches: number; structure_changes: number; restrictions: number; browser_visits: number; listings: number; open_tasks: number; templates: number; pending_versions: number;
  detail: { versions: Version[]; pages: { id: string; url: string; expected_cents: number; created_at: string }[]; designs: { id: string; features: string[]; seen: number; first_seen_at: string; last_seen_at: string }[]; days: Day[] } | null;
}
export interface Reading { id: string; created_at: string; reason: string | null; http_status: number | null; url?: string; final_url: string | null; shot: string | null; title?: string | null; product_id?: string | null; retailer?: string | null; retailer_id?: string | null; listing_id?: string | null; duration_ms?: number | null; result_status?: string | null;
  detail: { candidates?: Candidate[]; confidence?: { score: number; signals: { source: string; points: number }[]; penalties: { reason: string; points: number }[] }; notes?: string[]; checks?: { name: string; passed: boolean; detail: string }[]; adapter?: string; method?: string; readiness?: { outcome: string; ms: number; signals: string[] } | null; browser_ms?: number | null } }
export interface Task {
  id: string; kind: string; status: string; retailer_id: string | null; listing_id: string | null; version_id: string | null; domain: string | null; url: string | null; reason: string | null; detail: Record<string, unknown>; occurrences: number; created_at: string; last_seen_at: string; resolved_at: string | null; resolution: string | null;
  retailer: string | null; title: string | null; current_cents: number | null; product_id: string | null; mine: boolean | null; assigned_name: string | null; watchers: number; may_visit: boolean; revision: number | null; version_status: string | null;
  more?: { readings: Reading[]; shot: string | null; sessions: { id: string; status: string; end_reason: string | null; steps: number; created_at: string; mine: boolean }[] } | null;
}
export interface Tasks { total: number; counts: Record<string, number>; rows: Task[] }
export interface SessionState {
  id: string; status: "requested" | "opening" | "open" | "closed" | "failed"; mine: boolean; retailer: string; retailer_id: string; listing_id: string | null; task_id: string | null; title: string | null; url: string; end_reason: string | null; has_shot: boolean; has_page: boolean; waiting: number; updated_at: string; closes_at: string | null; current_cents: number | null; steps: number;
  view: { url?: string; title?: string; width?: number; height?: number; scrollY?: number; pageHeight?: number; note?: string | null }; pick: { text: string; cents: number | null; currency: string | null; selector: string | null } | null;
  result: { status: string; reason: string | null; cents: number | null; currency: string | null; original_cents: number | null; stock: string; confidence: number; name: string | null; candidates: Candidate[]; notes: string[] } | null;
}
export interface Schedule {
  profiles: { code: string; name: string; description: string; minutes: number; pages: number; every: number | null }[]; promotions: { id: string; name: string; starts_at: string; ends_at: string; retailer: string | null; running: boolean }[]; pages: number; watches: number; ahead: { hour: string; n: number }[]; due: number; ready: number; running: number; retrying: number; limit: number; slots: number; today_minutes: number; limit_minutes: number;
  stores: { id: string; name: string; min_interval_minutes: number; min_delay_seconds: number; max_concurrency: number; may_visit: boolean; pages: number; per_day: number | null }[]; reasons: { reason: string; n: number }[];
}
export interface Diagnosis { id: string; retailer_id: string; listing_id: string | null; product_id: string | null; url: string; visible: boolean | null; status: "queued" | "done" | "failed"; error: string | null; result: { status: string; cents: number | null; currency: string | null; name: string | null; stock: string; confidence: number; notes: string[] } | null; basis: string[]; version_id: string | null; version_status: string | null; revision: number | null; created_at: string; finished_at: string | null; compared: boolean; has_rules: boolean; has_shot: boolean; may_visit: boolean; outcome: string | null; reason: string | null; retailer: string; title: string | null; report: VisitReport | null; own_visit: OwnVisit | null; rules: Record<string, unknown> | null }
export interface Diagnoses { state: "ready" | "old" | "off"; total: number; rows: Diagnosis[] }
