import type { Currency, ExtractionResult, ObservationStatus, ProductIdentity } from "./types";
import { matchProducts } from "./identity";

export interface Baseline {
  amountCents: number;
  currency: Currency;
  observedAt: Date;
  /** Recent confirmed prices, newest first. */
  recentCents: number[];
  product: ProductIdentity | null;
}
export interface Check { name: string; passed: boolean; detail: string }
export interface Assessment { status: ObservationStatus; checks: Check[]; needsRecheck: boolean }

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, b * 0.005);

/**
 * Compares a new reading with what is already known. A failed check holds the reading back:
 * it is stored for review but never shown as confirmed and never triggers an alert.
 * `repeats` is how many earlier, separate readings already found this same new price.
 */
export function assessObservation(r: ExtractionResult, base: Baseline | null, repeats = 0): Assessment {
  const checks: Check[] = [];
  if (r.amountCents === null) return { status: r.status, checks, needsRecheck: false };
  const p = r.amountCents;
  checks.push({ name: "currency_known", passed: r.currency !== null, detail: r.currency ?? "none" });
  if (r.deliveryCents !== null) checks.push({ name: "not_delivery", passed: r.deliveryCents !== p, detail: `delivery ${r.deliveryCents}` });
  if (!base) {
    const bad = checks.some((c) => !c.passed);
    return { status: bad ? "unverified" : r.status, checks, needsRecheck: false };
  }
  checks.push({ name: "same_currency", passed: r.currency === base.currency, detail: `${base.currency} → ${r.currency}` });
  if (base.product && r.product.name) {
    const m = matchProducts(base.product, r.product);
    // A retitled page is normal. Contradicting identifiers are not.
    const swapped = m.decision === "different" && m.confidence >= 90;
    checks.push({ name: "same_product", passed: !swapped, detail: m.reasons.join(", ") });
  }
  const scale = near(p * 100, base.amountCents) || near(p, base.amountCents * 100) || near(p * 10, base.amountCents) || near(p, base.amountCents * 10);
  checks.push({ name: "decimal_place", passed: !scale, detail: `${base.amountCents} → ${p}` });
  const hard = checks.some((c) => !c.passed);
  const recent = base.recentCents.length ? base.recentCents : [base.amountCents];
  const lo = Math.min(...recent), hi = Math.max(...recent);
  const jump = p < lo * 0.6 || p > hi * 1.6;
  checks.push({ name: "expected_range", passed: !jump, detail: `recent ${lo}–${hi}` });
  // A big but genuine sale is accepted once a second, separate reading agrees.
  if (hard) return { status: "price_changed_unexpectedly", checks, needsRecheck: true };
  if (jump && !(repeats >= 1 && r.status === "confirmed")) return { status: "price_changed_unexpectedly", checks, needsRecheck: true };
  return { status: r.status, checks, needsRecheck: r.status === "probable" && p !== base.amountCents };
}
