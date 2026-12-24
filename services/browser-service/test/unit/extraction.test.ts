import { describe, expect, it } from "vitest";
import { extractPrice } from "../../src/extraction/index.js";
import {
  AGGREGATE_OFFER_PAGE,
  AMBIGUOUS_PRICES_PAGE,
  EMPTY_SHELL_PAGE,
  JSON_LD_PRODUCT_PAGE,
  MICRODATA_PAGE,
  RRP_AND_SALE_PAGE,
  SELECTOR_ONLY_PAGE,
  USD_PAGE,
} from "../fixtures/pages.js";

const baseConfig = {
  method: "auto" as const,
  priceSelectors: [] as string[],
  availabilitySelectors: [] as string[],
};

function extract(html: string, overrides: Partial<Parameters<typeof extractPrice>[0]> = {}) {
  return extractPrice({
    html,
    finalUrl: "https://www.jbhifi.com.au/products/test",
    monitorCurrency: "AUD",
    config: baseConfig,
    httpStatus: 200,
    ...overrides,
  });
}

describe("extractPrice — JSON-LD", () => {
  it("extracts the price, currency, availability and product title", () => {
    const outcome = extract(JSON_LD_PRODUCT_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).toBe(549);
    expect(outcome.currency).toBe("AUD");
    expect(outcome.availability).toBe("In stock");
    expect(outcome.extractionMethod).toContain("json_ld");
    expect(outcome.productTitle).toContain("Sony WH-1000XM6");
    expect(outcome.confidence).toBeGreaterThan(0.5);
    expect(outcome.sourceUrl).toContain("jbhifi.com.au");
  });

  it("handles a microdata-only page", () => {
    const outcome = extract(MICRODATA_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).toBe(3299);
    expect(outcome.availability).toBe("In stock");
    expect(outcome.extractionMethod).toContain("microdata");
  });

  it("uses lowPrice for an AggregateOffer and reports a range as ambiguous-free", () => {
    const outcome = extract(AGGREGATE_OFFER_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).toBe(799);
    expect(outcome.currency).toBe("AUD");
  });
});

describe("extractPrice — noise rejection", () => {
  it("selects the current price over RRP, save-amount, delivery and instalments", () => {
    const outcome = extract(RRP_AND_SALE_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).toBe(1199);
    expect(outcome.currency).toBe("AUD");
    // The RRP is reported separately and must be higher than the price.
    expect(outcome.rrp).toBe(1499);
    expect(outcome.availability).toBe("In stock");
  });

  it("does not treat an instalment or delivery amount as the price", () => {
    const outcome = extract(RRP_AND_SALE_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).not.toBe(100);
    expect(outcome.price).not.toBe(15);
    expect(outcome.price).not.toBe(300);
  });
});

describe("extractPrice — ambiguity", () => {
  it("returns an ambiguous failure rather than picking one of two equal prices", () => {
    const outcome = extract(AMBIGUOUS_PRICES_PAGE);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(["PRICE_AMBIGUOUS", "PRICE_NOT_FOUND"]).toContain(outcome.errorCode);
    // If ambiguous was detected, it must not carry a price.
    expect(outcome.candidates.length).toBeGreaterThan(0);
  });
});

describe("extractPrice — configured selectors and exclusions", () => {
  it("extracts from a configured selector and ignores an excluded related-products region", () => {
    const outcome = extract(SELECTOR_ONLY_PAGE, {
      config: {
        method: "auto",
        priceSelectors: [".my-price"],
        availabilitySelectors: [".my-stock"],
        excludeSelectors: [".related-products"],
      },
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.price).toBe(129);
    expect(outcome.availability).toBe("In stock");
  });

  it("does not find a price on an empty shell page", () => {
    const outcome = extract(EMPTY_SHELL_PAGE);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.errorCode).toBe("PRICE_NOT_FOUND");
  });
});

describe("extractPrice — currency", () => {
  it("reports a currency mismatch for an AUD monitor on a USD page", () => {
    const outcome = extract(USD_PAGE);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.errorCode).toBe("CURRENCY_MISMATCH");
  });

  it("accepts a USD page for a USD monitor", () => {
    const outcome = extract(USD_PAGE, { monitorCurrency: "USD" });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.currency).toBe("USD");
    expect(outcome.price).toBe(149.99);
  });
});

describe("extractPrice — diagnostics", () => {
  it("includes candidate diagnostics when extraction fails", () => {
    const outcome = extract(EMPTY_SHELL_PAGE);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.diagnostics).toBeDefined();
    expect(Array.isArray(outcome.diagnostics?.sources)).toBe(true);
  });

  it("keeps multiple candidates for a successful extraction", () => {
    const outcome = extract(RRP_AND_SALE_PAGE);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.candidates.length).toBeGreaterThan(1);
    for (const candidate of outcome.candidates) {
      expect(candidate).toHaveProperty("amount");
      expect(candidate).toHaveProperty("confidence");
      expect(candidate).toHaveProperty("method");
    }
  });
});
