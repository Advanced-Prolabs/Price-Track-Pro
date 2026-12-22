import type { Assessment } from "./anomaly";
import type { ExtractionResult } from "./types";

export type ReviewKind = "ambiguous_price" | "product_mismatch" | "page_changed" | "restricted_access" | "failed_extraction" | "new_store" | "adapter_update";

/** Decides whether a person needs to look, and why. `failures` counts readings since the last confirmed one. Passing trouble, such as a timeout, is left to retries. */
export function reviewKind(r: ExtractionResult, a: Assessment, o: { pageChanged: boolean; failures: number; neverConfirmed?: boolean }): ReviewKind | null {
  if (a.status === "confirmed" || a.status === "product_unavailable") return null;
  if (r.status === "blocked" || r.reason === "robots_disallowed" || r.reason === "login_required") return r.reason === "rate_limited" ? null : "restricted_access";
  if (a.checks.some((c) => c.name === "same_product" && !c.passed)) return "product_mismatch";
  // Other unusual prices already wait under "Prices to review".
  if (a.status === "price_changed_unexpectedly") return null;
  if (o.pageChanged) return "page_changed";
  if (r.reason === "ambiguous_price" || r.reason === "variant_required") return "ambiguous_price";
  if (r.reason === "variant_not_found") return "product_mismatch";
  // Somebody is waiting for a first price, so the first doubtful one is enough. Otherwise a second look comes first.
  if (r.amountCents !== null) return o.neverConfirmed || o.failures >= 2 ? "ambiguous_price" : null;
  if (["no_price", "not_a_product_page"].includes(r.reason ?? "")) return o.failures >= 2 ? "failed_extraction" : null;
  return o.failures >= 4 ? "failed_extraction" : null;
}
/** Kinds where opening the page for an operator is not offered, because the store has said no. */
export const NO_BROWSER: ReviewKind[] = ["restricted_access"];
