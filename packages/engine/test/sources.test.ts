import { describe, expect, it } from "vitest";
import { categorise, detectPublicData, emptyResult, FAILURE_CATEGORIES, isRefusal, parseFeed, planSources, publicDataUrl, readPublicData, RECOVERY, recoveryWait, type ExtractionResult, type FailureCategory, type FailureReason, type SourceQuestion, type SourceStats } from "../src/index";

const res = (x: Partial<ExtractionResult> = {}) => emptyResult("https://shop.example/p/1", x.status ?? "extraction_failed", x.reason ?? null, x);

describe("kinds of failure", () => {
  it.each<[FailureReason, FailureCategory]>([["navigation_failed", "navigation_failure"], ["timeout", "network_timeout"], ["render_failed", "rendering_failure"], ["browser_crash", "rendering_failure"], ["no_price", "missing_data"], ["not_found", "product_unavailable"], ["variant_not_found", "wrong_variant"], ["ambiguous_price", "price_ambiguity"], ["consent_required", "consent_required"], ["login_required", "authentication_required"], ["challenge", "captcha"], ["access_denied", "automation_refused"], ["robots_disallowed", "policy_restricted"], ["rate_limited", "rate_limited"], ["server_error", "temporary_outage"]])("%s is %s", (reason, want) => expect(categorise(res({ reason }), "extraction_failed")).toBe(want));
  it("tells a changed selector, an unclear currency and a wrong product from missing data", () => {
    expect(categorise(res({ reason: "no_price", selectors: { tried: 2, matched: 0 } }), "extraction_failed")).toBe("selector_changed"); expect(categorise(res({ amountCents: 100, currency: null }), "unverified")).toBe("currency_ambiguity");
    expect(categorise(res({ amountCents: 100, currency: "AUD" }), "price_changed_unexpectedly", [{ name: "same_product", passed: false, detail: "" }])).toBe("wrong_variant"); expect(categorise(res({ amountCents: 100, currency: "AUD" }), "probable")).toBe("price_ambiguity"); expect(categorise(res({ amountCents: 100, currency: "AUD" }), "confirmed")).toBeNull();
  });
  it("recovers differently, and never by visiting again after a refusal", () => {
    expect(RECOVERY.rendering_failure.change).toBe("new_browser"); expect(RECOVERY.network_timeout.change).toBe("wait_longer"); expect(RECOVERY.missing_data.change).toBe("other_method");
    const stops = FAILURE_CATEGORIES.filter(isRefusal); expect(stops).toEqual(["authentication_required", "captcha", "automation_refused", "policy_restricted", "rate_limited"]); for (const c of stops) expect(RECOVERY[c].tries).toBe(0); expect([1, 2, 3, 9].map((n) => recoveryWait(n, 0.5))).toEqual([30, 120, 480, 3600]);
  });
});

describe("choosing a source", () => {
  const now = new Date("2026-12-22T10:00:00Z"), ago = (h: number) => new Date(now.getTime() - h * 3_600_000), base: SourceQuestion = { mayVisit: true, allowBrowser: true, hasFeed: false, hasProvider: false, hasPublicData: false, stats: [], now };
  const s = (method: SourceStats["method"], x: Partial<SourceStats> = {}): SourceStats => ({ method, runs: 10, ok: 10, avgMs: 900, agreedAt: ago(1), disagreedAt: null, lastTriedAt: ago(1), ...x }), plan = (x: Partial<SourceQuestion>) => { const { order, compare } = planSources({ ...base, ...x }); return [order.join(">"), compare]; };
  it.each<[string, Partial<SourceQuestion>, string, boolean]>([
    ["a new store", {}, "page>browser", true], ["a store whose page data matched", { stats: [s("page")] }, "page>browser", false], ["a match that is a day old", { stats: [s("page", { agreedAt: ago(25) })] }, "page>browser", true],
    ["page data that was wrong this week", { stats: [s("page", { disagreedAt: ago(70) })] }, "browser", false], ["page data that never has the price", { stats: [s("page", { ok: 0, agreedAt: null })] }, "browser", false], ["the same, a day later", { stats: [s("page", { ok: 0, agreedAt: null, lastTriedAt: ago(25) })] }, "page>browser", true],
    ["public product data", { hasPublicData: true, stats: [s("public_data", { avgMs: 300 }), s("page")] }, "public_data>page>browser", false], ["a feed", { hasFeed: true, stats: [s("page")] }, "feed>page>browser", false], ["a feed at a closed store", { hasFeed: true, mayVisit: false }, "feed", false],
    ["a provider at a closed store", { hasProvider: true, mayVisit: false }, "provider", false], ["a closed store", { mayVisit: false }, "", false], ["a provider at an open store", { hasProvider: true, stats: [s("page")] }, "page>browser>provider", false], ["no browser", { allowBrowser: false }, "page", false]])("%s", (_, x, order, compare) => expect(plan(x)).toEqual([order, compare]));
});

describe("public product data", () => {
  const body = (x: object = {}) => ({ title: "Lamp", handle: "lamp", vendor: "Acme", available: true, variants: [{ id: 1, title: "Red", price: 4995, compare_at_price: 5995, available: true, barcode: "9312345678907" }], ...x }), o = { url: "https://shop.example/products/lamp", dataUrl: "https://shop.example/products/lamp.js", platform: "shopify" as const, currency: "AUD" as const };
  it("makes the address from the page's own", () => { expect(publicDataUrl("https://shop.example/collections/sale/products/lamp?variant=2", "shopify")).toBe("https://shop.example/products/lamp.js"); expect(publicDataUrl("https://shop.example/product/red-lamp/", "woocommerce")).toBe("https://shop.example/wp-json/wc/store/v1/products?slug=red-lamp"); expect(publicDataUrl("https://shop.example/pages/about", "shopify")).toBeNull(); expect(detectPublicData("<p>Shopify is mentioned here</p>")).toBeNull(); });
  it("reads a Shopify product, and only with a known currency", () => { expect(readPublicData(body(), o)).toMatchObject({ status: "confirmed", amountCents: 4995, originalCents: 5995, stock: "in_stock" }); expect(readPublicData(body(), { ...o, currency: null }).status).toBe("unverified"); });
  it("asks which option is meant when prices differ", () => { const two = body({ variants: [{ id: 1, title: "Red", price: 4995, available: true }, { id: 2, title: "Blue", price: 5995, available: false }] }); expect(readPublicData(two, o).reason).toBe("variant_required"); expect(readPublicData(two, { ...o, variantKey: "2" })).toMatchObject({ amountCents: 5995, stock: "out_of_stock", variantKey: "2" }); expect(readPublicData(two, { ...o, variantKey: "9" }).reason).toBe("variant_not_found"); });
  it("reads a WooCommerce product", () => { const w = [{ name: "Lamp &amp; shade", sku: "L1", is_in_stock: true, type: "simple", prices: { price: "4995", regular_price: "5995", currency_code: "AUD", currency_minor_unit: 2, price_range: null } }], q = { ...o, platform: "woocommerce" as const, currency: null }; expect(readPublicData(w, q)).toMatchObject({ status: "confirmed", amountCents: 4995, currency: "AUD", product: { name: "Lamp & shade" } }); expect(readPublicData([], q).reason).toBe("not_found"); });
});

describe("feeds", () => {
  it("reads comma, tab and XML files in Google's form", () => {
    const want = { url: "https://s.example/a", gtin: "09312345678907", cents: 7900, originalCents: 9900, currency: "AUD", stock: "in_stock", title: 'Lamp, 12" red' };
    expect(parseFeed('\uFEFFid,title,link,price,sale_price,availability,gtin\r\n1,"Lamp, 12"" red",https://s.example/a,99.00 AUD,79.00 AUD,in_stock,9312345678907\r\n', "csv").items[0]).toMatchObject(want); expect(parseFeed('id\ttitle\tlink\tprice\tsale_price\tavailability\tgtin\n1\t"Lamp, 12"" red"\thttps://s.example/a\t99.00 AUD\t79.00 AUD\tin stock\t9312345678907', "csv").items[0]).toMatchObject(want);
    expect(parseFeed('<rss xmlns:g="http://base.google.com/ns/1.0"><channel><item><g:id>1</g:id><title>Lamp, 12" red</title><link>https://s.example/a</link><g:price>99.00 AUD</g:price><g:sale_price>79.00 AUD</g:sale_price><g:availability>in stock</g:availability><g:gtin>9312345678907</g:gtin></item></channel></rss>', "xml").items[0]).toMatchObject(want);
  });
  it("follows the given names, and never guesses a currency or a price", () => {
    const j = JSON.stringify({ Items: [{ TrackingUrl: "https://t.example/1", Target: "https://s.example/a", Now: "79.00" }] }), map = { items: "Items", url: "Target", price: "Now" }; expect(parseFeed(j, "json", map, "AUD").items[0]).toMatchObject({ url: "https://s.example/a", cents: 7900 }); expect(parseFeed(j, "json", map)).toMatchObject({ items: [], skipped: 1, problems: ["1 without a currency"] });
    expect(parseFeed("not a feed", "csv").problems[0]).toMatch(/could not be read/); expect(parseFeed("a,b\n1,2", "csv")).toMatchObject({ items: [], problems: ["1 without a price"] });
  });
});
