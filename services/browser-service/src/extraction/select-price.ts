import type { PriceCandidate } from "../domain/types.js";

/**
 * Confidence-based price selection.
 *
 * Several candidates are normal on a retailer page: the selling price, an RRP
 * strikethrough, a per-month instalment, a delivery fee, "save $200". Selection
 * keeps every candidate (for diagnostics) and picks the best eligible one, but
 * refuses to pick at all when two different eligible amounts are convincing
 * enough to be indistinguishable. An ambiguous page returns ambiguity, never
 * a confident guess.
 */

export interface SelectionResult {
  /** The chosen candidate, or null when no eligible price exists. */
  selected: PriceCandidate | null;
  /** True when at least two distinct eligible prices compete closely. */
  ambiguous: boolean;
  /** All candidates, in the order they were scored. */
  ranked: PriceCandidate[];
  reason: string;
}

export interface SelectOptions {
  /**
   * Two candidates within this relative difference are considered competing.
   * 0.02 means amounts within 2% of each other cannot be separated.
   */
  ambiguityTolerance?: number;
  /** Minimum score a candidate must reach to be selected at all. */
  minimumConfidence?: number;
}

/** Coarse preference for the method that produced a candidate. */
function methodBonus(method: string): number {
  if (method.startsWith("json_ld_offer") || method === "schema_offer") return 0.1;
  if (method.startsWith("json_ld")) return 0.07;
  if (method.startsWith("microdata")) return 0.05;
  if (method.startsWith("open_graph")) return 0.03;
  if (method.startsWith("adapter:")) return 0.06;
  if (method.startsWith("configured:")) return 0.04;
  if (method.startsWith("generic")) return -0.05;
  return 0;
}

export function scoreCandidate(candidate: PriceCandidate): number {
  let score = candidate.confidence + methodBonus(candidate.method);
  if (candidate.priceType === "promotional") score += 0.02;
  if (candidate.priceType === "rrp") score -= 0.5;
  if (!candidate.eligible) score = Math.min(score, 0.1);
  if (candidate.currency === null) score -= 0.15;
  // Guard against scores outside the documented 0..1 range.
  return Math.max(0, Math.min(1, score));
}

export function selectPrice(candidates: PriceCandidate[], options: SelectOptions = {}): SelectionResult {
  const tolerance = options.ambiguityTolerance ?? 0.02;
  const minimumConfidence = options.minimumConfidence ?? 0.45;

  const ranked = candidates
    .map((candidate, index) => ({ candidate, score: scoreCandidate(candidate), index }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      // On a tie, the larger amount is more likely the product price: an
      // instalment or an accessory is usually a fraction of it.
      if (b.candidate.amount !== a.candidate.amount) return b.candidate.amount - a.candidate.amount;
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);

  const eligible = ranked.filter((candidate) => candidate.eligible && candidate.confidence > 0 && scoreCandidate(candidate) >= minimumConfidence);
  if (eligible.length === 0) {
    const any = ranked[0];
    return {
      selected: null,
      ambiguous: false,
      ranked,
      reason: any ? `No eligible price candidate (${eligible.length} of ${ranked.length} eligible)` : "No price candidates found",
    };
  }

  const best = eligible[0]!;
  const bestScore = scoreCandidate(best);

  // Find eligible candidates that are a different amount but nearly as strong.
  const competitors = eligible.slice(1).filter((candidate) => {
    if (Math.abs(candidate.amount - best.amount) / Math.max(best.amount, 0.01) <= tolerance) return false;
    return Math.abs(scoreCandidate(candidate) - bestScore) < 0.05;
  });

  if (competitors.length > 0) {
    const distinct = new Set([best.amount, ...competitors.map((candidate) => candidate.amount)]);
    return {
      selected: null,
      ambiguous: true,
      ranked,
      reason: `${distinct.size} competing prices found (${[...distinct].map((amount) => amount.toFixed(2)).join(", ")}) with comparable confidence`,
    };
  }

  return { selected: best, ambiguous: false, ranked, reason: `Selected ${best.method} at ${best.amount.toFixed(2)} (score ${bestScore.toFixed(2)})` };
}

/** Merges duplicated candidates (same amount and currency) keeping the strongest. */
export function dedupeCandidates(candidates: PriceCandidate[]): PriceCandidate[] {
  const byKey = new Map<string, PriceCandidate>();
  for (const candidate of candidates) {
    const key = `${candidate.amount.toFixed(2)}:${candidate.currency ?? "?"}:${candidate.priceType}`;
    const existing = byKey.get(key);
    if (!existing || scoreCandidate(candidate) > scoreCandidate(existing)) {
      byKey.set(key, candidate);
    }
  }
  return [...byKey.values()];
}
