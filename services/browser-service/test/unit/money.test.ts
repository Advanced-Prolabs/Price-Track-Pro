import { describe, expect, it } from "vitest";
import {
  classifyPriceContext,
  detectCurrency,
  ineligibleReason,
  isDeliveryLine,
  isKnownCurrency,
  isPlausiblePrice,
  parseAmountOnly,
  parseMoney,
} from "../../src/extraction/money.js";

describe("parseMoney", () => {
  it("parses an Australian dollar amount", () => {
    const result = parseMoney("$549.00");
    expect(result).not.toBeNull();
    expect(result?.amount).toBe(549);
    expect(result?.currency).toBe("AUD");
  });

  it("parses a comma-grouped amount", () => {
    expect(parseMoney("$1,499.00")?.amount).toBe(1499);
  });

  it("parses A$ and AU$ prefixes", () => {
    expect(parseMoney("A$999.00")?.currency).toBe("AUD");
    expect(parseMoney("AU$1,199.00")?.currency).toBe("AUD");
    expect(parseMoney("AU$1,199.00")?.amount).toBe(1199);
  });

  it("parses a trailing currency code", () => {
    expect(parseMoney("299.00 AUD")).toMatchObject({ amount: 299, currency: "AUD" });
  });

  it("detects non-AUD currencies", () => {
    expect(parseMoney("$149.99 USD")?.currency).toBe("USD");
    expect(parseMoney("£99.99")?.currency).toBe("GBP");
    expect(parseMoney("€199.00")?.currency).toBe("EUR");
  });

  it("accepts a bare number only when a fallback currency is supplied", () => {
    expect(parseMoney("549.00")).toBeNull();
    expect(parseMoney("549.00", "AUD")?.amount).toBe(549);
  });

  it("returns null for text with no amount", () => {
    expect(parseMoney("Price unavailable")).toBeNull();
    expect(parseMoney("")).toBeNull();
  });

  it("handles non-breaking spaces", () => {
    expect(parseMoney("$\u00a0549.00")?.amount).toBe(549);
  });

  it("captures at most two decimal places (never invents cents)", () => {
    expect(parseMoney("$19.999")?.amount).toBe(19.99);
    expect(parseMoney("$19.995")?.amount).toBe(19.99);
  });
});

describe("parseAmountOnly", () => {
  it("accepts numbers and numeric strings", () => {
    expect(parseAmountOnly(1499)).toBe(1499);
    expect(parseAmountOnly("1499.00")).toBe(1499);
    expect(parseAmountOnly("1,499.00")).toBe(1499);
  });

  it("rejects zero, negative and non-numeric input", () => {
    expect(parseAmountOnly(0)).toBeNull();
    expect(parseAmountOnly(-5)).toBeNull();
    expect(parseAmountOnly("free")).toBeNull();
  });
});

describe("ineligibleReason", () => {
  it("rejects an RRP", () => {
    expect(ineligibleReason("RRP $1,499.00")).toBe("rrp");
  });

  it("rejects a was-price", () => {
    expect(ineligibleReason("was $1,499.00")).toBe("was_price");
  });

  it("rejects a save amount", () => {
    expect(ineligibleReason("Save $300")).toBe("discount_amount");
  });

  it("rejects an instalment", () => {
    expect(ineligibleReason("or $100.00 per month")).toBe("instalment");
  });

  it("rejects financing", () => {
    // "per month" is matched first, so the reason is the more specific instalment one.
    expect(ineligibleReason("$100 per month interest free with Afterpay")).toBe("instalment");
    expect(ineligibleReason("Interest free finance with Afterpay")).toBe("financing");
  });

  it("rejects a delivery fee", () => {
    expect(ineligibleReason("Delivery $15.00")).toBe("delivery");
  });

  it("rejects an accessory amount", () => {
    expect(ineligibleReason("Extended warranty $99")).toBe("accessory");
  });

  it("accepts a plain price line", () => {
    expect(ineligibleReason("$549.00")).toBeNull();
    expect(ineligibleReason("Our price $549.00")).toBeNull();
  });
});

describe("classifyPriceContext", () => {
  it("classifies rrp, financing, delivery, accessory, promotional and current", () => {
    expect(classifyPriceContext("RRP $1,499")).toBe("rrp");
    expect(classifyPriceContext("$100 per month")).toBe("financing");
    expect(classifyPriceContext("Delivery $15")).toBe("delivery");
    expect(classifyPriceContext("Extended warranty")).toBe("accessory");
    expect(classifyPriceContext("On sale now")).toBe("promotional");
    expect(classifyPriceContext("Our price today")).toBe("current");
  });
});

describe("detectCurrency", () => {
  it("prefers an explicit code over a symbol", () => {
    expect(detectCurrency("$149.99 USD")).toBe("USD");
  });

  it("falls back to AUD for a bare dollar sign", () => {
    expect(detectCurrency("$149.99")).toBe("AUD");
  });

  it("returns the fallback when nothing is present", () => {
    expect(detectCurrency("no currency here", "NZD")).toBe("NZD");
    expect(detectCurrency("no currency here")).toBeNull();
  });
});

describe("isDeliveryLine", () => {
  it("flags a delivery line but not a free-delivery line", () => {
    expect(isDeliveryLine("Delivery $15.00")).toBe(true);
    expect(isDeliveryLine("Free delivery")).toBe(false);
  });
});

describe("isKnownCurrency", () => {
  it("accepts known ISO codes and rejects others", () => {
    expect(isKnownCurrency("AUD")).toBe(true);
    expect(isKnownCurrency("USD")).toBe(true);
    expect(isKnownCurrency("aud")).toBe(false);
    expect(isKnownCurrency("XXX")).toBe(false);
  });
});

describe("isPlausiblePrice", () => {
  it("rejects zero and negative amounts", () => {
    expect(isPlausiblePrice(0, "AUD")).toBe(false);
    expect(isPlausiblePrice(-10, "AUD")).toBe(false);
  });

  it("rejects an implausibly large amount for AUD", () => {
    expect(isPlausiblePrice(500_000, "AUD")).toBe(false);
    expect(isPlausiblePrice(1999, "AUD")).toBe(true);
  });

  it("allows larger amounts for JPY", () => {
    expect(isPlausiblePrice(500_000, "JPY")).toBe(true);
  });
});
