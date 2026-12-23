import type { ExtractionResult, FailureReason, ObservationStatus } from "./types";
import type { Check } from "./anomaly";

/** What actually went wrong, in terms that decide what to do next. */
export const FAILURE_CATEGORIES = [
  "navigation_failure", "network_timeout", "rendering_failure", "missing_data", "selector_changed", "product_unavailable", "wrong_variant", "price_ambiguity", "currency_ambiguity",
  "consent_required", "authentication_required", "captcha", "automation_refused", "policy_restricted", "rate_limited", "temporary_outage",
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

const BY_REASON: Record<FailureReason, FailureCategory> = {
  navigation_failed: "navigation_failure", unsafe_url: "navigation_failure", too_large: "navigation_failure", unsupported_content: "navigation_failure",
  timeout: "network_timeout", render_failed: "rendering_failure", browser_crash: "rendering_failure", no_price: "missing_data", not_a_product_page: "missing_data", not_found: "product_unavailable",
  variant_not_found: "wrong_variant", variant_required: "wrong_variant", ambiguous_price: "price_ambiguity", consent_required: "consent_required", login_required: "authentication_required",
  challenge: "captcha", access_denied: "automation_refused", robots_disallowed: "policy_restricted", policy_restricted: "policy_restricted", rate_limited: "rate_limited", server_error: "temporary_outage", network_error: "temporary_outage",
};

/** Names the failure, or null when the reading was good. */
export function categorise(r: Pick<ExtractionResult, "reason" | "amountCents" | "currency" | "selectors">, status: ObservationStatus, checks: Check[] = []): FailureCategory | null {
  if (status === "confirmed") return null;
  const bad = (n: string) => checks.some((c) => c.name === n && !c.passed);
  const by = r.reason ? BY_REASON[r.reason] : null;
  // The store's saved price location has gone. The general reader found nothing either, or nothing it could be sure of.
  if (r.selectors.tried > 0 && r.selectors.matched === 0 && (by === "missing_data" || by === "price_ambiguity" || (!by && status !== "product_unavailable"))) return "selector_changed";
  if (by) return by;
  if (status === "product_unavailable") return "product_unavailable";
  if (bad("same_product")) return "wrong_variant";
  if (r.amountCents !== null && (r.currency === null || bad("currency_known") || bad("same_currency"))) return "currency_ambiguity";
  return r.amountCents === null ? "missing_data" : "price_ambiguity";
}

export type RecoveryStep = "wait_longer" | "new_browser" | "other_method" | "general_reader" | "recheck_rules" | "retry";
export interface Recovery {
  /** Extra tries within this check. The wait before each grows. */
  tries: number;
  /** What the next try does differently. */
  change: RecoveryStep;
  /** The store said no. Nothing of ours visits it again by itself until the pause ends or a person decides. */
  stop: boolean;
  /** Ask a person after this many checks in a row, or never. */
  reviewAfter: number | null;
  notifyAdmins: boolean;
  /** Sources that don't visit the store may still be used. */
  otherSources: boolean;
  plan: string;
}
const go = (tries: number, change: RecoveryStep, reviewAfter: number | null, plan: string): Recovery => ({ tries, change, stop: false, reviewAfter, notifyAdmins: false, otherSources: true, plan });
const halt = (notifyAdmins: boolean, reviewAfter: number | null, plan: string): Recovery => ({ tries: 0, change: "recheck_rules", stop: true, reviewAfter, notifyAdmins, otherSources: true, plan });

/** One recovery for each kind of failure. A refusal never leads to another visit under a different name or address. */
export const RECOVERY: Record<FailureCategory, Recovery> = {
  navigation_failure: go(2, "retry", 4, "Try again with growing waits, then ask a person to check the address."),
  network_timeout: go(2, "wait_longer", 4, "Try again later and allow the page more time."),
  rendering_failure: go(2, "new_browser", 3, "Open the page again in a new browser and allow more time. If it still fails, use the page's own data."),
  missing_data: go(1, "other_method", 2, "Read the page again with every permitted method, then ask a person."),
  selector_changed: go(0, "general_reader", 1, "Use the general reader at once, and prepare new reading rules for this store."),
  product_unavailable: go(0, "retry", null, "Keep the last price, mark it as unavailable, and look again less often."),
  wrong_variant: go(0, "retry", 1, "Don't use the price. Ask which option is meant."),
  price_ambiguity: go(1, "other_method", 2, "Look for a second method that agrees. Until one does, no price is confirmed."),
  currency_ambiguity: go(0, "retry", 1, "Don't use the price. Ask a person which currency the store shows."),
  consent_required: go(1, "wait_longer", 2, "Open the page again and answer the cookie notice, then ask a person."),
  authentication_required: halt(true, 1, "Stop. We don't sign in to stores. Look for a feed or another permitted source."),
  captcha: halt(true, 1, "Stop. We don't solve human checks. Look for a feed or another permitted source, or have a person record the price."),
  automation_refused: halt(true, 1, "Stop. Look for a feed or another permitted source, or have a person record the price."),
  policy_restricted: halt(true, 1, "Stop. The store's published rules or our own setting don't allow this page to be visited."),
  rate_limited: halt(false, null, "Stop until the time the store gives, then continue more slowly."),
  temporary_outage: go(3, "retry", 6, "Try again with growing waits. The store or the network is having trouble."),
};
/** Seconds before the next try: 30, 120, 480, with a little spread so stores aren't visited in step. */
export const recoveryWait = (attempt: number, jitter = Math.random()) => Math.round(Math.min(3600, 30 * 4 ** Math.max(0, attempt - 1)) * (0.8 + jitter * 0.4));
export const isRefusal = (c: FailureCategory | null) => c !== null && RECOVERY[c].stop;
