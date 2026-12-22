import { describe, expect, it } from "vitest";
import {
  adapterFor, assessObservation, classifyContext, decimalToCents, discountPct, emptyIdentity, evaluateRule, findMoney, freshState, matchProducts,
  modelFromTitle, nextCheckMinutes, normaliseGtin, parsePriceValue, emptyResult, type Baseline, type ListingView, type ProductIdentity, type Rule,
} from "../src";

const id = (p: Partial<ProductIdentity>): ProductIdentity => ({ ...emptyIdentity(), ...p });

describe("money", () => {
  it.each([["1,299", 129900], ["1299.5", 129950], ["1 299.00", 129900], ["0.99", 99], ["12,34", null], ["1.299,00", null], ["1,29900", null], ["9.999", null]])("%s", (s, c) => expect(decimalToCents(s)).toBe(c));
  it("reads currencies and ignores bare numbers", () => {
    expect(findMoney("Model 1299 now $1,299.00 or US$899 or A$ 1,350").map((m) => [m.cents, m.currency])).toEqual([[129900, null], [89900, "USD"], [135000, "AUD"]]);
    expect(findMoney("$1,29900")).toEqual([]);
  });
  it("rejects zero, negatives and several prices in one field", () => {
    expect(parsePriceValue("0.00")).toBeNull(); expect(parsePriceValue(-5)).toBeNull(); expect(parsePriceValue("$49 - $89")).toBeNull();
    expect(parsePriceValue(1299.99)).toBe(129999);
  });
  it("calculates discounts", () => { expect(discountPct(90000, 100000)).toBe(10); expect(discountPct(100, 100)).toBeNull(); expect(discountPct(100, null)).toBeNull(); });
});

describe("context", () => {
  it.each([
    ["RRP ", "", "original"], ["Was ", " Now", "original"], ["Save ", "", "saving"], ["", " off", "saving"], ["4 payments of ", "", "instalment"], ["", "/week", "instalment"],
    ["Delivery ", "", "delivery"], ["Free delivery ", "", "unknown"], ["Member price ", "", "member"], ["Now ", " RRP $1,499", "sale"], ["", " RRP $1,499", "unknown"], ["", " per month", "subscription"],
  ])("%s…%s", (b, a, k) => expect(classifyContext(b, a)).toBe(k));
});

describe("identity", () => {
  it("checks barcodes", () => { expect(normaliseGtin("9312345678907")).toBe("09312345678907"); expect(normaliseGtin("9312345678901")).toBeNull(); expect(normaliseGtin("0000000000000")).toBeNull(); });
  it("finds model numbers, not specifications", () => {
    expect(modelFromTitle("De'Longhi Eletta Explore ECAM45086T Coffee Machine")).toBe("ECAM45086T");
    expect(modelFromTitle("Apple iPhone 17 256GB Black")).toBeNull();
  });
  it("matches the same model across retailers", () => {
    const m = matchProducts(id({ name: "De'Longhi Eletta Explore ECAM45086T", brand: "De'Longhi" }), id({ name: "DeLonghi Eletta Explore Fully Automatic Coffee Machine ECAM450.86.T", model: "ECAM450.86.T", brand: "DELONGHI" }));
    expect(m).toMatchObject({ decision: "same", basis: "brand_model" });
  });
  it("matches on barcode", () => expect(matchProducts(id({ name: "A", gtins: ["09312345678907"] }), id({ name: "B", gtins: ["09312345678907"] })).decision).toBe("same"));
  it.each([
    ["capacity", "Acme Phone X200 128GB", "Acme Phone X200 256GB"], ["colour", "Acme Kettle KT1234 Black", "Acme Kettle KT1234 White"],
    ["condition", "Acme Phone X2000", "Acme Phone X2000 Refurbished"], ["bundle", "Acme Drill DR1234", "Acme Drill DR1234 + Battery"], ["model", "Acme Drill DR1234", "Acme Drill DR9999"],
  ])("keeps a different %s apart", (_, a, b) => expect(matchProducts(id({ name: a, brand: "Acme" }), id({ name: b, brand: "Acme" })).decision).toBe("different"));
  it("never merges on title alone", () => expect(matchProducts(id({ name: "Ceramic Dinner Plate Large Round" }), id({ name: "Ceramic Dinner Plate Large Round" })).decision).toBe("review"));
  it("sends a barcode that contradicts the size to review", () => expect(matchProducts(id({ name: "X 128GB", gtins: ["09312345678907"] }), id({ name: "X 256GB", gtins: ["09312345678907"] })).decision).toBe("review"));
});

describe("anomalies", () => {
  const base: Baseline = { amountCents: 129900, currency: "AUD", observedAt: new Date(), recentCents: [129900, 134900], product: id({ name: "Acme Drill DR1234", brand: "Acme" }) };
  const read = (cents: number, x = {}) => emptyResult("https://a.com.au/p", "confirmed", null, { amountCents: cents, currency: "AUD", product: id({ name: "Acme Drill DR1234", brand: "Acme" }), ...x });
  it("accepts an ordinary change", () => expect(assessObservation(read(119900), base).status).toBe("confirmed"));
  it.each([["÷100", 1299], ["×100", 12990000], ["÷10", 12990]])("holds a decimal slip %s even when repeated", (_, c) => expect(assessObservation(read(c), base, 5).status).toBe("price_changed_unexpectedly"));
  it("holds a currency change", () => expect(assessObservation(read(129900, { currency: "USD" }), base).status).toBe("price_changed_unexpectedly"));
  it("holds a different variant", () => expect(assessObservation(read(125000, { product: id({ name: "Acme Drill DR9999", brand: "Acme" }) }), base).status).toBe("price_changed_unexpectedly"));
  it("holds a delivery charge", () => expect(assessObservation(read(9900, { deliveryCents: 9900 }), base).status).toBe("price_changed_unexpectedly"));
  it("accepts a real half-price sale once it repeats", () => {
    expect(assessObservation(read(64900), base, 0)).toMatchObject({ status: "price_changed_unexpectedly", needsRecheck: true });
    expect(assessObservation(read(64900), base, 1).status).toBe("confirmed");
  });
  it("does not upgrade a weak reading", () => expect(assessObservation({ ...read(119900), status: "unverified" }, base).status).toBe("unverified"));
});

describe("alert rules", () => {
  const rule = (r: Partial<Rule>): Rule => ({ id: "r", type: "price_below", scope: "any", listingId: null, thresholdCents: 90000, thresholdPct: null, baseline: "previous", cooldownHours: 0, status: "active", suspendedUntil: null, ...r });
  const view = (v: Partial<ListingView>): ListingView => ({ listingId: "a", currentCents: 89900, previousCents: 99900, startCents: 100000, priorLowCents: 95000, discountPct: null, stock: "in_stock", previousStock: "in_stock", ...v });
  const now = new Date("2027-01-01T00:00:00Z");
  const run = (r: Rule, views: ListingView[], s = freshState(), at = now) => evaluateRule(r, s, "a", views, at);
  it("fires below the target, not at it", () => { expect(run(rule({}), [view({})]).fire).toBe(true); expect(run(rule({}), [view({ currentCents: 90000 })]).fire).toBe(false); });
  it("fires once, then re-arms only after the price clearly recovers", () => {
    const a = run(rule({}), [view({})]);
    expect(run(rule({}), [view({ currentCents: 89000 })], a.state).fire).toBe(false);
    const wobble = run(rule({}), [view({ currentCents: 90100 })], a.state);
    expect(wobble.state.armed).toBe(false);
    const back = run(rule({}), [view({ currentCents: 95000 })], a.state);
    expect(back.state.armed).toBe(true);
    expect(run(rule({}), [view({})], back.state).fire).toBe(true);
  });
  it("respects the quiet period", () => {
    const s = { armed: true, lastTriggeredAt: new Date(now.getTime() - 3_600_000), lastTriggeredCents: 80000 };
    expect(run(rule({ cooldownHours: 24 }), [view({})], s).fire).toBe(false);
  });
  it("tracks rises", () => {
    expect(run(rule({ type: "price_above", thresholdCents: 120000 }), [view({ currentCents: 121000 })]).fire).toBe(true);
    expect(run(rule({ type: "rise_pct", thresholdPct: 5 }), [view({ currentCents: 106000, previousCents: 100000 })]).fire).toBe(true);
    expect(run(rule({ type: "rise_pct", thresholdPct: 5 }), [view({ currentCents: 105000, previousCents: 100000 })]).fire).toBe(false);
  });
  it("measures drops from the chosen baseline", () => {
    expect(run(rule({ type: "drop_pct", thresholdPct: 10, baseline: "start" }), [view({ currentCents: 89000 })]).fire).toBe(true);
    expect(run(rule({ type: "drop_pct", thresholdPct: 10 }), [view({ currentCents: 95000 })]).fire).toBe(false);
  });
  it("needs a true new low", () => { expect(run(rule({ type: "new_low" }), [view({})]).fire).toBe(true); expect(run(rule({ type: "new_low" }), [view({ priorLowCents: 89900 })]).fire).toBe(false); });
  it("reports stock returning", () => { expect(run(rule({ type: "back_in_stock" }), [view({ previousStock: "out_of_stock" })]).fire).toBe(true); expect(run(rule({ type: "back_in_stock" }), [view({})]).fire).toBe(false); });
  it("compares retailers", () => {
    const r = rule({ type: "cheapest_retailer", listingId: "a" });
    expect(run(r, [view({}), view({ listingId: "b", currentCents: 95000 })]).fire).toBe(true);
    expect(run(r, [view({}), view({ listingId: "b", currentCents: 85000 })]).fire).toBe(false);
  });
  it("handles all-retailer scope", () => expect(run(rule({ scope: "all" }), [view({}), view({ listingId: "b", currentCents: 95000 })]).fire).toBe(false));
  it("ignores paused rules and ends a suspension on time", () => {
    expect(run(rule({ status: "paused" }), [view({})]).fire).toBe(false);
    expect(run(rule({ status: "suspended", suspendedUntil: new Date(now.getTime() + 1) }), [view({})]).fire).toBe(false);
    expect(run(rule({ status: "suspended", suspendedUntil: new Date(now.getTime() - 1) }), [view({})]).fire).toBe(true);
  });
});

describe("schedule and adapters", () => {
  const s = { status: "confirmed" as const, reason: null, requestedMinutes: 60, policyMinutes: 360, consecutiveFailures: 0, changes30d: 2, watchers: 1 };
  it("never beats the retailer's limit", () => expect(nextCheckMinutes(s, () => 0)).toBeGreaterThanOrEqual(360));
  it("backs off after failures and refusals", () => {
    expect(nextCheckMinutes({ ...s, status: "extraction_failed", reason: "timeout", consecutiveFailures: 3 }, () => 0.5)).toBe(2880);
    expect(nextCheckMinutes({ ...s, status: "blocked", reason: "challenge" })).toBe(10080);
    expect(nextCheckMinutes({ ...s, policyMinutes: 60, status: "blocked", reason: "rate_limited", retryAfterSeconds: 7200 })).toBe(120);
  });
  it("matches whole domains only", () => {
    expect(adapterFor("https://www.jbhifi.com.au/products/x").id).toBe("jbhifi");
    expect(adapterFor("https://notjbhifi.com.au/x").id).toBe("generic"); expect(adapterFor("https://jbhifi.com.au.evil.com/x").id).toBe("generic");
  });
});
