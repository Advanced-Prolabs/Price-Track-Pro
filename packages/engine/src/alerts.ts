import type { StockStatus } from "./types";

export type RuleType =
  | "price_below" | "price_above" | "drop_pct" | "rise_pct" | "new_low" | "back_in_stock" | "cheapest_retailer" | "discount_pct";
export type RuleScope = "any" | "listing" | "cheapest" | "all";

export interface Rule {
  id: string;
  type: RuleType;
  scope: RuleScope;
  listingId: string | null;
  thresholdCents: number | null;
  thresholdPct: number | null;
  /** Compare percentages with the price when tracking started, or with the last different price. */
  baseline: "start" | "previous";
  cooldownHours: number;
  status: "active" | "paused" | "suspended";
  suspendedUntil: Date | null;
}
export interface RuleState { armed: boolean; lastTriggeredAt: Date | null; lastTriggeredCents: number | null }
export interface ListingView {
  listingId: string;
  currentCents: number | null;
  previousCents: number | null;
  startCents: number | null;
  /** Lowest confirmed price before the current one. */
  priorLowCents: number | null;
  discountPct: number | null;
  stock: StockStatus;
  previousStock: StockStatus;
}
export interface RuleOutcome { fire: boolean; state: RuleState; listingId: string | null; cents: number | null; previousCents: number | null; reason: string }

export const freshState = (): RuleState => ({ armed: true, lastTriggeredAt: null, lastTriggeredCents: null });

/** The condition must clear by this margin before the same rule can fire again. */
const MARGIN = 0.01;
type Test = { met: boolean; cleared: boolean };
const pct = (from: number, to: number) => ((to - from) / from) * 100;

function test(rule: Rule, v: ListingView, all: ListingView[]): Test {
  const p = v.currentCents;
  if (rule.type === "back_in_stock") {
    const up = ["in_stock", "limited", "preorder"].includes(v.stock);
    return { met: up && v.previousStock === "out_of_stock", cleared: v.stock === "out_of_stock" };
  }
  if (p === null) return { met: false, cleared: false };
  const t = rule.thresholdCents ?? 0, x = rule.thresholdPct ?? 0;
  const from = rule.baseline === "start" ? v.startCents : v.previousCents;
  switch (rule.type) {
    case "price_below": return { met: p < t, cleared: p >= t * (1 + MARGIN) };
    case "price_above": return { met: p > t, cleared: p <= t * (1 - MARGIN) };
    case "drop_pct": { const d = from ? -pct(from, p) : 0; return { met: !!from && d > x, cleared: rule.baseline === "previous" ? d <= x : d <= x - 1 }; }
    case "rise_pct": { const d = from ? pct(from, p) : 0; return { met: !!from && d > x, cleared: rule.baseline === "previous" ? d <= x : d <= x - 1 }; }
    case "new_low": return { met: v.priorLowCents !== null && p < v.priorLowCents, cleared: true };
    case "discount_pct": { const d = v.discountPct ?? 0; return { met: d >= x && x > 0, cleared: d < x - 1 }; }
    case "cheapest_retailer": {
      const others = all.filter((o) => o.listingId !== v.listingId && o.currentCents !== null && o.stock !== "out_of_stock").map((o) => o.currentCents!);
      const low = Math.min(...others);
      return { met: others.length > 0 && v.stock !== "out_of_stock" && p < low, cleared: others.length > 0 && p > low };
    }
  }
}

/**
 * Decides whether a rule fires. A rule fires once, then waits: it re-arms only after its
 * condition has cleared, and never sends twice inside its cooldown.
 */
export function evaluateRule(rule: Rule, state: RuleState, changedListingId: string, views: ListingView[], now: Date): RuleOutcome {
  const quiet = (reason: string, s = state): RuleOutcome => ({ fire: false, state: s, listingId: null, cents: null, previousCents: null, reason });
  if (rule.status === "paused") return quiet("paused");
  if (rule.status === "suspended" && (!rule.suspendedUntil || rule.suspendedUntil > now)) return quiet("suspended");
  const priced = views.filter((v) => v.currentCents !== null);
  const cheapest = [...priced].filter((v) => v.stock !== "out_of_stock").sort((a, b) => a.currentCents! - b.currentCents!)[0];
  let subjects: ListingView[];
  if (rule.scope === "listing" || rule.type === "cheapest_retailer" && rule.listingId) subjects = views.filter((v) => v.listingId === rule.listingId);
  else if (rule.scope === "cheapest") subjects = cheapest ? [cheapest] : [];
  else subjects = views;
  if (!subjects.length) return quiet("no price yet");

  const results = subjects.map((v) => ({ v, ...test(rule, v, views) }));
  const met = rule.scope === "all" ? results.every((r) => r.met) : results.some((r) => r.met);
  const cleared = rule.scope === "all" ? results.some((r) => r.cleared) : results.every((r) => r.cleared);
  if (!met) return quiet(cleared ? "condition clear" : "not met", cleared ? { ...state, armed: true } : state);
  const hits = results.filter((r) => r.met).sort((a, b) => (a.v.currentCents ?? Infinity) - (b.v.currentCents ?? Infinity));
  const hit = hits.find((r) => r.v.listingId === changedListingId) ?? hits[0]!;
  // Change-based rules describe an event, so each new event may fire.
  const eventBased = rule.type === "new_low" || ((rule.type === "drop_pct" || rule.type === "rise_pct") && rule.baseline === "previous");
  if (eventBased && hit.v.listingId !== changedListingId) return quiet("another retailer changed");
  if (!state.armed && !eventBased) return quiet("already sent for this condition");
  if (state.lastTriggeredCents !== null && hit.v.currentCents === state.lastTriggeredCents && eventBased) return quiet("same price as last alert");
  if (state.lastTriggeredAt && now.getTime() - state.lastTriggeredAt.getTime() < rule.cooldownHours * 3_600_000) return quiet("in quiet period");
  return {
    fire: true, listingId: hit.v.listingId, cents: hit.v.currentCents, previousCents: hit.v.previousCents, reason: rule.type,
    state: { armed: false, lastTriggeredAt: now, lastTriggeredCents: hit.v.currentCents },
  };
}
