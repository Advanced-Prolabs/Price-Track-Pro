import { describe, expect, it } from "vitest";
import { adapterFor, chooseProfile, DEFAULT_CONFIG, emptyResult, extractFromPage, judgeTest, matchTemplate, pageStructure, parseConfig, planNextCheck, proposeConfig, reviewKind, safeSelector, stableName, withConfig, type PageSnapshot, type ScheduleInput } from "../src";

const snap = (html: string, x: Partial<PageSnapshot> = {}): PageSnapshot => ({ url: "https://shop.example/products/a", finalUrl: "https://shop.example/products/a", status: 200, headers: {}, html, networkJson: [], rendered: [], method: "static", ...x });
const page = (price: string, box = `<div class="lamp-box"><span class="lamp-amount">$${price}</span></div>`, name = "Acme Lamp LX100") => `<html lang="en-AU"><body><main><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name, sku: "1", offers: { "@type": "Offer", price, priceCurrency: "AUD" } })}</script><h1 class="lamp-name">${name}</h1>${box}<button>Add to cart</button></main></body></html>`;
const read = (html: string, config: unknown, approved = true) => { const p = snap(html); return extractFromPage(p, { adapter: withConfig(adapterFor(p.url), parseConfig(config).config, 1, approved) }); };

describe("saved store settings", () => {
  it("keeps valid settings and fills in the rest", () => {
    const c = { productPaths: ["/products/*"], method: "static", selectors: [{ kind: "current", css: "span.lamp-amount" }], currency: "aud", ready: { timeoutMs: 8000 } };
    expect(parseConfig(c)).toEqual({ problems: [], config: { ...DEFAULT_CONFIG, productPaths: ["/products/*"], method: "static", selectors: [{ kind: "current", css: "span.lamp-amount" }], currency: "AUD", ready: { selector: null, settleMs: 600, timeoutMs: 8000 } } });
    expect(parseConfig(parseConfig(c).config).problems).toEqual([]);
  });
  it.each([[{ cookies: "a=b" }], [{ password: "x" }], [{ script: "alert(1)" }], [{ selectors: [{ kind: "current", css: "a:has(b)" }] }], [{ selectors: [{ kind: "delivery", css: "p" }] }], [{ ready: { timeoutMs: 600_000 } }], [{ block: ["document"] }], [{ productPaths: ["https://other.example/"] }], [{ dataPaths: [{ kind: "current", label: "x", path: "a..b", unit: "cents" }] }], ["text"], [null]])("refuses %j", (raw) => { expect(parseConfig(raw).problems.length).toBeGreaterThan(0); });
  it("accepts only simple selectors", () => { for (const s of ["#price", '[data-testid="price"]', "div.a > span.b"]) expect(safeSelector(s), s).toBe(true); for (const s of ["", "a:contains(x)", "a{}", "x".repeat(201), "p:nth-child(2n+1)", 5]) expect(safeSelector(s), String(s)).toBe(false); });
  it("recognises names a build tool made up", () => { for (const n of ["price-now", "product__title", "lampAmount"]) expect(stableName(n), n).toBe(true); for (const n of ["css-1x2y3z", "sc-bdVaJa", "x123456", "_a1B2c"]) expect(stableName(n), n).toBe(false); });
  it("lets a person's approval, and nothing else, give a saved location full weight", () => {
    const cfg = { selectors: [{ kind: "current", css: "span.lamp-amount" }] }; expect(read(page("49.00"), cfg)).toMatchObject({ status: "confirmed", amountCents: 4900, selectors: { tried: 1, matched: 1 }, adapterVersion: "1.0.0+r1" });
    expect(read(page("49.00"), cfg).confidence.score).toBeGreaterThanOrEqual(read(page("49.00"), cfg, false).confidence.score);
  });
});

describe("suggesting and testing", () => {
  it("suggests from a confirmed page, and says why", () => {
    const p = snap(page("49.00")), r = extractFromPage(p), s = proposeConfig(p, r, { staticEnough: true }); expect(s).toMatchObject({ priceCents: 4900, config: { method: "static", productPaths: ["/products/*"], selectors: [{ kind: "current", css: "span.lamp-amount" }] } }); expect(s.basis).toContain("price found at span.lamp-amount");
  });
  it("suggests no price location when the price is not known", () => { const p = snap("<html><body><main><h1>Lamp</h1><p>$49</p><p>$59</p></main></body></html>"); expect(proposeConfig(p, extractFromPage(p), { staticEnough: false }).config.selectors).toEqual([]); });
  it("passes only with proof", () => {
    const good = read(page("49.00"), { selectors: [{ kind: "current", css: "span.lamp-amount" }] }), plain = extractFromPage(snap(page("49.00")));
    expect(judgeTest(good, plain, null).passed).toBe(true); expect(judgeTest(good, plain, 5900)).toMatchObject({ passed: false, reason: "read a different price", expected: 5900 });
    expect(judgeTest(read(page("49.00"), { selectors: [{ kind: "current", css: "span.gone" }] }), plain, 4900).passed).toBe(false);
    expect(judgeTest(good, { ...plain, status: "unverified" }, null).passed).toBeNull(); expect(judgeTest({ ...good, status: "blocked" }, plain, 4900).passed).toBeNull();
  });
});

describe("page designs", () => {
  const a = pageStructure(snap(page("49.00")));
  it("ignores content and notices a new design", () => {
    expect(pageStructure(snap(page("9999.00", undefined, "Another Lamp LX900"))).fingerprint).toBe(a.fingerprint); expect(matchTemplate(a, [])).toMatchObject({ changed: false }); expect(matchTemplate(a, [a])).toMatchObject({ similarity: 1, changed: false });
    const other = pageStructure(snap(`<html><body><app-shell><h1 class="hero">Lamp</h1><price-panel><b class="total">$49</b></price-panel></app-shell></body></html>`)); expect(matchTemplate(other, [a]).changed).toBe(true);
  });
  it("stores no words or prices from the page", () => { expect(JSON.stringify(a.features)).not.toMatch(/49|Acme|LX100/); });
});

describe("when a person is asked", () => {
  const ask = (x: object, o: { pageChanged?: boolean; failures?: number; checks?: { name: string; passed: boolean; detail: string }[]; as?: "unverified" | "extraction_failed" | "blocked" | "confirmed" | "price_changed_unexpectedly" } = {}) => { const r = { ...emptyResult("https://shop.example/a", "extraction_failed", "no_price"), ...x }; return reviewKind(r, { status: o.as ?? r.status, checks: o.checks ?? [], needsRecheck: false }, { pageChanged: false, failures: 1, ...o }); };
  it("sorts problems by kind and leaves passing trouble to retries", () => {
    expect(ask({ status: "confirmed", reason: null })).toBeNull(); expect(ask({ status: "blocked", reason: "challenge" })).toBe("restricted_access"); expect(ask({ status: "blocked", reason: "rate_limited" })).toBeNull();
    expect(ask({ reason: "ambiguous_price" })).toBe("ambiguous_price"); expect(ask({}, { pageChanged: true })).toBe("page_changed"); expect(ask({}, { failures: 1 })).toBeNull(); expect(ask({}, { failures: 2 })).toBe("failed_extraction");
    expect(ask({ reason: "timeout" }, { failures: 3 })).toBeNull(); expect(ask({ reason: "timeout" }, { failures: 4 })).toBe("failed_extraction"); expect(ask({ reason: "variant_not_found" })).toBe("product_mismatch");
    expect(ask({ amountCents: 1 }, { as: "price_changed_unexpectedly", checks: [{ name: "same_product", passed: false, detail: "" }] })).toBe("product_mismatch"); expect(ask({ amountCents: 1 }, { as: "price_changed_unexpectedly" })).toBeNull();
  });
});

describe("scheduling", () => {
  const base: ScheduleInput = { status: "confirmed", reason: null, requestedMinutes: 1440, policyMinutes: 60, planMinutes: 60, consecutiveFailures: 0, changes30d: 1, watchers: 1 }, mid = () => 0.5, plan = (x: Partial<ScheduleInput>) => planNextCheck({ ...base, ...x }, mid);
  it.each<[string, Partial<ScheduleInput>, string, number]>([
    ["an ordinary product", {}, "standard", 1440], ["a quiet product", { changes30d: 0 }, "standard", 1440], ["a price that changes often", { changes30d: 3 }, "active", 720], ["several customers", { watchers: 6 }, "active", 720], ["a price near a target", { nearestTargetPct: 2 }, "high_interest", 360],
    ["a sale period", { promotion: true, changes30d: 0 }, "active", 720], ["a sale period and a moving price", { promotion: true }, "high_interest", 360], ["a big recent change", { lastChangePct: -12, hoursSinceChange: 5 }, "event", 180], ["back in stock", { hoursSinceRestock: 3 }, "event", 180], ["an old change", { lastChangePct: -12, hoursSinceChange: 90 }, "standard", 1440]])("%s", (_, x, profile, minutes) => { expect(plan(x)).toMatchObject({ profile, minutes }); });
  it("never goes past the store's limit or the customers' plans", () => { expect(plan({ hoursSinceRestock: 1, policyMinutes: 720 }).minutes).toBe(720); expect(plan({ hoursSinceRestock: 1, planMinutes: 1440 }).minutes).toBe(1440); expect(plan({ hoursSinceRestock: 1, planMinutes: undefined }).minutes).toBe(1440); });
  it("eases off near capacity, and uses administrators' own intervals", () => { expect(chooseProfile({ ...base, hoursSinceRestock: 1, load: 0.9 }).profile).toBe("high_interest"); expect(plan({ hoursSinceRestock: 1, profiles: { standard: 1440, active: 720, high_interest: 360, event: 90 } }).minutes).toBe(90); });
  it("waits a day after a refusal, whatever else is happening", () => { expect(plan({ status: "blocked", reason: "challenge", hoursSinceRestock: 1, promotion: true }).minutes).toBe(1440); });
});

describe("each store's own browser settings", () => {
  it("accepts only known values, and falls back to ours", () => {
    expect(parseConfig({ browser: { width: 412, height: 915, locale: "en-NZ", timezone: "Pacific/Auckland", visible: true } })).toMatchObject({ problems: [], config: { browser: { width: 412, height: 915, locale: "en-NZ", timezone: "Pacific/Auckland", visible: true } } });
    const bad = parseConfig({ browser: { width: 10, locale: "x y", timezone: "Mars/Base", visible: "yes", userAgent: "Chrome" } }); expect(bad.problems).toHaveLength(5); expect(bad.config.browser).toEqual(DEFAULT_CONFIG.browser);
  });
  it("slows every page down when checks are near capacity", () => {
    const at = (load: number) => planNextCheck({ status: "confirmed", reason: null, requestedMinutes: 60, policyMinutes: 60, consecutiveFailures: 0, changes30d: 0, watchers: 1, load }, () => 0.5).minutes; expect([at(0.5), at(0.9), at(1.5)]).toEqual([60, 120, 240]);
  });
});
