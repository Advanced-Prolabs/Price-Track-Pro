import { describe, expect, it } from "vitest";
import { dedupeCandidates, scoreCandidate, selectPrice } from "../../src/extraction/select-price.js";
import type { PriceCandidate } from "../../src/domain/types.js";

function candidate(overrides: Partial<PriceCandidate> & { amount: number }): PriceCandidate {
  return {
    currency: "AUD",
    method: "json_ld_offer",
    raw: `$${overrides.amount}`,
    confidence: 0.9,
    priceType: "current",
    eligible: true,
    ...overrides,
  };
}

describe("scoreCandidate", () => {
  it("gives structured candidates a bonus and generic candidates a penalty", () => {
    expect(scoreCandidate(candidate({ amount: 100, method: "json_ld_offer" }))).toBeGreaterThan(
      scoreCandidate(candidate({ amount: 100, method: "generic_price" })),
    );
  });

  it("penalises an RRP candidate heavily", () => {
    expect(scoreCandidate(candidate({ amount: 100, priceType: "rrp" }))).toBeLessThanOrEqual(0.5);
    expect(scoreCandidate(candidate({ amount: 100, priceType: "rrp" }))).toBeLessThan(
      scoreCandidate(candidate({ amount: 100, priceType: "current" })),
    );
  });

  it("caps an ineligible candidate", () => {
    expect(scoreCandidate(candidate({ amount: 100, eligible: false }))).toBeLessThanOrEqual(0.1);
  });

  it("penalises a candidate with no currency", () => {
    expect(scoreCandidate(candidate({ amount: 100, currency: null }))).toBeLessThan(
      scoreCandidate(candidate({ amount: 100, currency: "AUD" })),
    );
  });
});

describe("selectPrice", () => {
  it("selects the single eligible price", () => {
    const result = selectPrice([candidate({ amount: 549 })]);
    expect(result.ambiguous).toBe(false);
    expect(result.selected?.amount).toBe(549);
  });

  it("prefers the current price over an RRP", () => {
    const result = selectPrice([
      candidate({ amount: 1499, priceType: "rrp", confidence: 0.9 }),
      candidate({ amount: 1199, priceType: "current", confidence: 0.9 }),
    ]);
    expect(result.selected?.amount).toBe(1199);
    expect(result.ambiguous).toBe(false);
  });

  it("ignores an ineligible instalment amount", () => {
    const result = selectPrice([
      candidate({ amount: 1199, confidence: 0.9 }),
      candidate({ amount: 100, eligible: false, reason: "instalment", confidence: 0.9 }),
    ]);
    expect(result.selected?.amount).toBe(1199);
  });

  it("reports ambiguity when two comparable prices compete", () => {
    const result = selectPrice([
      candidate({ amount: 999, confidence: 0.9, method: "adapter:x" }),
      candidate({ amount: 1199, confidence: 0.9, method: "adapter:x" }),
    ]);
    expect(result.ambiguous).toBe(true);
    expect(result.selected).toBeNull();
  });

  it("does not treat two nearby amounts (within tolerance) as ambiguous", () => {
    const result = selectPrice([
      candidate({ amount: 100, confidence: 0.9 }),
      candidate({ amount: 100.5, confidence: 0.9 }),
    ]);
    // Within the 2% tolerance the two amounts are the same price, so the
    // selection is unambiguous. On an equal score the larger amount wins.
    expect(result.ambiguous).toBe(false);
    expect(result.selected?.amount).toBe(100.5);
  });

  it("returns no selection when nothing is eligible", () => {
    const result = selectPrice([
      candidate({ amount: 100, eligible: false, reason: "delivery" }),
      candidate({ amount: 50, eligible: false, reason: "accessory" }),
    ]);
    expect(result.selected).toBeNull();
    expect(result.ambiguous).toBe(false);
  });

  it("returns no selection for an empty candidate list", () => {
    const result = selectPrice([]);
    expect(result.selected).toBeNull();
    expect(result.ranked).toHaveLength(0);
  });

  it("rejects a candidate below the minimum confidence", () => {
    const result = selectPrice([candidate({ amount: 100, confidence: 0.1, method: "generic_price" })]);
    expect(result.selected).toBeNull();
  });
});

describe("dedupeCandidates", () => {
  it("merges duplicate amounts keeping the strongest method", () => {
    const deduped = dedupeCandidates([
      candidate({ amount: 549, method: "generic_price", confidence: 0.5 }),
      candidate({ amount: 549, method: "json_ld_offer", confidence: 0.9 }),
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.method).toBe("json_ld_offer");
  });

  it("keeps distinct amounts", () => {
    const deduped = dedupeCandidates([candidate({ amount: 549 }), candidate({ amount: 1199 })]);
    expect(deduped).toHaveLength(2);
  });
});
