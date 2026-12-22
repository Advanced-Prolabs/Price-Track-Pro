import type { ConfidenceBreakdown, Currency, PriceCandidate, SignalSource } from "./types";

/**
 * Signals fall into groups. JSON-LD, microdata and meta tags are written by the same page
 * template, so together they count once. The same goes for page text and the rendered page.
 */
type Group = "api" | "structured" | "adapter" | "visible" | "embedded";
const GROUP: Record<SignalSource, Group> = {
  api: "api", json_ld: "structured", microdata: "structured", meta: "structured", adapter: "adapter",
  dom: "visible", rendered: "visible", embedded: "embedded", network: "embedded", human: "api",
};
export interface Weights { api: number; structured: number; adapter: number; adapterUnvalidated: number; visible: number; embedded: number; agreement: number; conflict: number }
export const DEFAULT_WEIGHTS: Weights = { api: 100, structured: 25, adapter: 25, adapterUnvalidated: 10, visible: 20, embedded: 15, agreement: 15, conflict: 30 };
export const THRESHOLDS = { confirmed: 60, probable: 40 };

export interface Consensus {
  amountCents: number | null;
  currency: Currency | null;
  confidence: ConfidenceBreakdown;
  groups: number;
  ambiguous: boolean;
  notes: string[];
}

const selling = (c: PriceCandidate) => c.kind === "current" || c.kind === "sale";

/** Chooses the selling price that independent signals agree on. Returns no price rather than guess. */
export function decidePrice(input: PriceCandidate[], defaultCurrency: Currency | null, weights: Weights = DEFAULT_WEIGHTS): Consensus {
  const notes: string[] = [];
  let cands = input.map((c) => ({ ...c, currency: c.currency ?? defaultCurrency }));

  // Structured data often keeps the full price during a sale. If the page itself strikes that
  // amount out beside a lower selling price, believe the page.
  const visibleSell = cands.filter((c) => GROUP[c.source] === "visible" && selling(c));
  for (const c of cands) {
    if (GROUP[c.source] === "visible" || !selling(c)) continue;
    const struck = cands.some((o) => GROUP[o.source] === "visible" && o.kind === "original" && o.amountCents === c.amountCents);
    if (struck && visibleSell.some((v) => v.amountCents < c.amountCents) && !visibleSell.some((v) => v.amountCents === c.amountCents)) {
      c.kind = "original"; notes.push("structured price is shown on the page as the old price");
    }
  }

  const supported = new Set(cands.filter(selling).map((c) => c.amountCents));
  // An unlabelled number on the page may back up a price found elsewhere, but never propose one.
  cands = cands.filter((c) => selling(c) || (c.kind === "unknown" && supported.has(c.amountCents)));

  const byAmount = new Map<string, Map<Group, PriceCandidate>>();
  for (const c of cands) {
    const k = `${c.amountCents}|${c.currency ?? "?"}`;
    const g = byAmount.get(k) ?? new Map<Group, PriceCandidate>();
    const group = GROUP[c.source], prev = g.get(group);
    if (!prev || (!prev.validated && c.validated)) g.set(group, c);
    byAmount.set(k, g);
  }
  const weigh = (g: Group, c: PriceCandidate) => (g === "adapter" && !c.validated ? weights.adapterUnvalidated : weights[g]);
  const ranked = [...byAmount].map(([key, groups]) => {
    const signals = [...groups].map(([g, c]) => ({ source: c.source, points: weigh(g, c), group: g }));
    const agreement = groups.size > 1 ? weights.agreement : 0;
    return { key, groups, signals, agreement, raw: signals.reduce((s, x) => s + x.points, 0) + agreement };
  }).sort((a, b) => b.raw - a.raw || b.groups.size - a.groups.size);

  const best = ranked[0];
  if (!best) return { amountCents: null, currency: null, confidence: { score: 0, signals: [], agreement: 0, penalties: [] }, groups: 0, ambiguous: false, notes };
  const [amt, cur] = best.key.split("|");
  const penalties: { reason: string; points: number }[] = [];
  // A group that proposes only a different price is a disagreement.
  for (const g of ["structured", "adapter", "visible", "embedded", "api"] as Group[]) {
    if (best.groups.has(g)) continue;
    const rivals = cands.filter((c) => GROUP[c.source] === g && selling(c));
    if (rivals.length) penalties.push({ reason: `${g} shows ${[...new Set(rivals.map((r) => (r.amountCents / 100).toFixed(2)))].slice(0, 3).join(", ")}`, points: weights.conflict });
  }
  // Two different selling prices from the best price's own group.
  const own = new Set(cands.filter((c) => selling(c) && best.groups.has(GROUP[c.source]) && GROUP[c.source] === "structured").map((c) => c.amountCents));
  if (own.size > 1) penalties.push({ reason: "structured data has more than one selling price", points: 15 });
  if (cur === "?") penalties.push({ reason: "currency not stated", points: 20 });
  const score = Math.max(0, Math.min(100, best.raw - penalties.reduce((s, p) => s + p.points, 0)));
  const tie = ranked[1] !== undefined && ranked[1].raw >= best.raw && ranked[1].key.split("|")[0] !== amt;
  return {
    amountCents: tie ? null : Number(amt), currency: cur === "?" ? null : (cur as Currency),
    confidence: { score: tie ? 0 : score, signals: best.signals.map(({ source, points }) => ({ source, points })), agreement: best.agreement, penalties },
    groups: best.groups.size, ambiguous: tie || penalties.some((p) => / shows /.test(p.reason)), notes,
  };
}
