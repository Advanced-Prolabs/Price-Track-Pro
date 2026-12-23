import { describe, expect, it } from "vitest";
import { adapterFor, cleanPath, cleanRequest, cleanText, compareVisits, emptyIdentity, explainVisit, extractFromPage, findProductData, keepUseful, MAX_REQUESTS, parseConfig, parseOwnVisit, proposeConfig, readHar, sameSite, totalsOf, valuesAt, withConfig, type BrowserTraits, type PageSnapshot, type VisitReport, type VisitRequest } from "../src";

const PAGE = "https://www.shop.com.au/lamp-lx100", lamp = { ...emptyIdentity(), name: "Acme Lamp LX100", sku: "L1", gtins: ["09300601131389"] };
const req = (url: string, x: Partial<VisitRequest> = {}) => cleanRequest(url, PAGE, { type: "fetch", status: 200, ms: 10, bytes: 100, json: true, ...x })!;
const traits: BrowserTraits = { app: "PriceTrackPro 1.0", automated: true, languages: ["en-AU"], timezone: "Australia/Sydney", window: "1366×900", scale: 1, touch: false, pointer: "fine", motion: "full", theme: "light", cookies: true, storage: null, webgl: false, h264: false, features: ["WebSocket"] };
const visit = (x: Partial<VisitReport> = {}): VisitReport => { const requests = x.requests ?? [req(PAGE, { type: "document" })]; return { outcome: "read", reason: null, httpStatus: 200, finalUrl: PAGE, visible: false, ms: 1000, readiness: null, consentWall: false, traits, timing: null, console: [], data: [], ...x, requests, totals: totalsOf(requests) }; };
const codes = (f: { code: string }[]) => f.map((x) => x.code);

describe("cleaning what a visit leaves behind", () => {
  it("keeps the names of parameters and drops their values", () => {
    const r = req("https://api.shop.com.au/v2/price/12345?sku=L1&token=abc123&email=jo@example.com#x"); expect(r).toMatchObject({ host: "api.shop.com.au", path: "/v2/price/12345", keys: ["sku", "token", "email"], own: true }); expect(JSON.stringify(r)).not.toMatch(/abc123|example\.com/);
  });
  it.each([["/account/orders/88123/view", "/account/orders/*/view"], ["/u/jo%40example.com/list", "/u/*/list"], ["/s/9f8e7d6c5b4a39281706f5e4d3c2b1a0/x", "/s/*/x"], ["/p/3f2504e0-4f89-11d3-9a0c-0305e82c3301", "/p/*"], ["/a;jsessionid=AB12/b", "/a/b"], ["/delonghi-eletta-explore-wifi-connect-titan-coffee-machine-ecam45086t", "/delonghi-eletta-explore-wifi-connect-titan-coffee-machine-ecam45086t"]])("%s", (a, b) => { expect(cleanPath(a)).toBe(b); });
  it.each([["mail jo.b@example.com now", "mail [email] now"], ["token=abcDEF123 failed", "token [removed] failed"], ["Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.x.y", null], ["card 4111 1111 1111 1111 declined", "card [number] declined"], ["GET https://x.example/a?key=1&t=2 404", "GET https://x.example/a 404"], ["Uncaught TypeError: x is not a function", "Uncaught TypeError: x is not a function"]])("%s", (a, b) => { const c = cleanText(a); if (b) expect(c).toBe(b); else expect(c).not.toMatch(/eyJ/); });
  it("knows which hosts belong to the store", () => { expect(sameSite(PAGE, "https://api.shop.com.au/")).toBe(true); expect(sameSite(PAGE, "https://other.com.au/")).toBe(false); expect(sameSite("https://a.example.com/", "https://b.example.com/")).toBe(true); });
  it("keeps the store's own requests when there are too many", () => { const many = [...Array.from({ length: 400 }, (_, i) => req(`https://ads.example/p${i}`, { type: "image" })), req("https://www.shop.com.au/api/price")]; const k = keepUseful(many); expect(k).toHaveLength(MAX_REQUESTS); expect(k.at(-1)!.path).toBe("/api/price"); });
});

describe("a visit in somebody's own browser", () => {
  const har = JSON.stringify({ log: { browser: { name: "Firefox", version: "1" }, pages: [{ id: "p", title: "Lamp for jo@example.com", pageTimings: { onContentLoad: 800, onLoad: 1500 } }], entries: [
    { pageref: "p", _resourceType: "document", time: 300, request: { method: "GET", url: `${PAGE}?uid=77`, headers: [{ name: "Cookie", value: "session=SECRET" }], cookies: [{ name: "session", value: "SECRET" }] }, response: { status: 200, content: { mimeType: "text/html", size: 10, text: "<p>SECRET</p>" }, bodySize: 500, headers: [{ name: "Set-Cookie", value: "a=SECRET" }] }, timings: { wait: 120 } },
    { pageref: "p", time: 80, request: { method: "POST", url: "https://www.shop.com.au/api/price?session=SECRET", postData: { text: "SECRET" } }, response: { status: 200, content: { mimeType: "application/json", text: '{"a":"SECRET"}' }, bodySize: 60 } }] } });
  it("reads a HAR file and keeps no cookie, header, answer or value", () => {
    const v = readHar(har); expect(v).toMatchObject({ host: "www.shop.com.au", app: "Firefox", timing: { firstByte: 120, content: 800, loaded: 1500 } }); expect(v.requests).toMatchObject([{ type: "document", path: "/lamp-lx100", keys: ["uid"] }, { method: "POST", type: "fetch", path: "/api/price", keys: ["session"], json: true }]);
    expect(JSON.stringify(v)).not.toMatch(/SECRET|jo@|77/); expect(parseOwnVisit(JSON.parse(JSON.stringify(v)))).toEqual(v);
  });
  it.each(["", "{}", '{"log":{"entries":[]}}', "[1]"])("refuses a file that is not one: %s", (t) => { expect(() => readHar(t)).toThrow("not_har"); });
  it("drops anything unexpected that is sent instead", () => {
    const v = parseOwnVisit({ host: "www.shop.com.au", app: "x".repeat(500), cookies: "SECRET", traits: { ...traits, secret: "SECRET" }, requests: [{ host: "www.shop.com.au", path: "/a?x=SECRET", keys: ["k"], cookie: "SECRET", type: "fetch", status: 200 }, null, 5], timing: { firstByte: -1, content: 5, loaded: 1e9 } })!;
    expect(JSON.stringify(v)).not.toMatch(/SECRET/); expect(v.requests).toHaveLength(1); expect(v.timing).toEqual({ firstByte: null, content: 5, loaded: null }); expect(parseOwnVisit({})).toBeNull(); expect(parseOwnVisit("x")).toBeNull();
  });
});

describe("explaining a visit", () => {
  it("calls a refusal a refusal, and says to stop", () => { const f = explainVisit(visit({ outcome: "refused", reason: "challenge" })); expect(codes(f)).toEqual(["refused"]); expect(f[0]!.next).toContain("not a fault to fix"); });
  it.each<[string, Partial<VisitReport>, string[]]>([
    ["a failed data request", { outcome: "unread", reason: "no_price", requests: [req("https://www.shop.com.au/api/price", { status: 500 })] }, ["data_failed"]],
    ["a data request that the store refused", { outcome: "unread", reason: "no_price", requests: [req("https://www.shop.com.au/api/price", { status: 403 })] }, ["data_refused"]],
    ["a script error", { outcome: "unread", reason: "render_failed", console: [{ kind: "exception", text: "missing is not defined", own: true, times: 1 }] }, ["script_error", "no_price"]],
    ["somebody else's script error", { outcome: "unread", reason: "no_price", console: [{ kind: "exception", text: "x", own: false, times: 1 }] }, ["no_price"]],
    ["a missing page", { outcome: "failed", reason: "not_found", httpStatus: 404 }, ["not_opened", "gone"]], ["a slow store", { outcome: "failed", reason: "timeout", httpStatus: null }, ["timeout"]],
    ["pictures we left out", { requests: [req("https://www.shop.com.au/a.jpg", { type: "image", status: null, failed: "skipped" })] }, ["read"]]])("finds %s", (_, x, want) => { expect(codes(explainVisit(visit(x)))).toEqual(want); });
});

describe("comparing two visits", () => {
  const mine: BrowserTraits = { ...traits, app: "Chrome 143", automated: false, languages: ["en-US"], webgl: true, features: ["WebSocket", "popover"] };
  it("offers no difference as a way past a refusal", () => { const c = compareVisits(visit({ outcome: "refused", reason: "challenge" }), { traits: mine, requests: [req(PAGE, { type: "document" })] }); expect(codes(c.findings)).toEqual(["refused"]); expect(c.findings[0]!.next).toContain("so we don't"); expect(c.requests).toEqual([]); });
  it("marks what says who we are as never changed", () => { const id = compareVisits(visit(), { traits: mine, requests: [] }).traits.filter((t) => t.kind === "identity"); expect(id.map((t) => t.name)).toEqual(["Name", "Says it's automated"]); for (const t of id) expect(t.note).toContain("never"); });
  it("names settings that a store may be given", () => { const c = compareVisits(visit(), { traits: mine, requests: [] }); expect(c.traits.filter((t) => t.kind === "setting").map((t) => t.name)).toEqual(["Language"]); expect(codes(c.findings)).toEqual(["settings"]); });
  it("finds a request that fails only here, whatever product it is about", () => {
    const c = compareVisits(visit({ outcome: "unread", reason: "no_price", requests: [req("https://www.shop.com.au/api/price/123", { status: 500 })] }), { traits: null, requests: [req("https://www.shop.com.au/api/price/987"), req("https://www.shop.com.au/api/stock"), req("https://ads.example/x")] });
    expect(c.requests).toEqual([{ what: "GET www.shop.com.au/api/price/*", type: "fetch", kind: "failed_here", ours: "HTTP 500", theirs: "HTTP 200" }, { what: "GET www.shop.com.au/api/stock", type: "fetch", kind: "missing_here", ours: "Not asked", theirs: "HTTP 200" }]); expect(codes(c.findings)).toEqual(["failed_here", "missing_here"]);
  });
  it("says when a store refuses only our data request", () => { const c = compareVisits(visit({ outcome: "unread", reason: "no_price", requests: [req("https://www.shop.com.au/api/price", { status: 403 })] }), { traits: null, requests: [req("https://www.shop.com.au/api/price")] }); expect(codes(c.findings)).toEqual(["data_refused"]); });
  it("says when nothing important differs", () => { expect(codes(compareVisits(visit(), { traits, requests: [req(PAGE, { type: "document" })] }).findings)).toEqual(["same"]); });
});

describe("product data in the page's own answers", () => {
  const body = { status: "ok", results: [{ sku: "Z9", title: "Other Kettle K200", cost: { ticket: 60, sellNow: 4900 } }, { sku: "L1", title: "Acme Lamp LX100", barcode: "9300601131389", cost: { ticket: 60, sellNow: 4900 }, inStock: true }] }, url = "https://www.shop.com.au/api/v2/search/88123?q=x";
  it("finds the price, name, number and stock of this product, and where", () => { const d = findProductData([{ url, body }, { url: "https://www.shop.com.au/api/ads", body: { price: 49 } }], lamp, 4900); expect(d.map((x) => [x.field, x.path, x.agrees, x.usable])).toEqual([["price", "results.*.cost.sellNow", true, true], ["gtin", "results.*.barcode", true, false], ["sku", "results.*.sku", true, false], ["name", "results.*.title", true, false], ["stock", "results.*.inStock", false, false]]); expect(d[0]!.source).toBe("/api/v2/search/*"); });
  it("never trusts an amount when no price was confirmed", () => { const d = findProductData([{ url, body: { item: { sku: "L1", price: 49 } } }], lamp, null); expect(d.find((x) => x.field === "price")).toMatchObject({ agrees: false, usable: false }); });
  it("follows the product, not its place in the list", () => { expect(valuesAt({ r: [body.results[1], body.results[0]] }, "r.*.sku", lamp)).toEqual(["L1"]); expect(valuesAt({ r: [{ sku: "Z9" }] }, "r.*.sku", lamp)).toEqual([]); expect(valuesAt({ r: 1 }, "r.*.sku", lamp)).toEqual([]); });
  it("turns it into a rule that reads the same product elsewhere in the list, and fails without it", () => {
    const html = `<html lang="en-AU"><body><main><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: lamp.name, sku: "L1", offers: { "@type": "Offer", price: "49.00", priceCurrency: "AUD" } })}</script><h1>${lamp.name}</h1><p>$49</p><button>Add to cart</button></main></body></html>`;
    const page = (b: unknown): PageSnapshot => ({ url: PAGE, finalUrl: PAGE, status: 200, headers: {}, html, networkJson: [{ url, body: b }], rendered: [], method: "browser" });
    const p = proposeConfig(page(body), extractFromPage(page(body)), { staticEnough: false }); expect(p.config.dataPaths).toEqual([{ kind: "current", label: "/api/v2/search/*", path: "results.*.cost.sellNow", unit: "cents" }]); expect(parseConfig(p.config).problems).toEqual([]);
    const only = { ...p.config, selectors: [] }, read = (b: unknown) => extractFromPage(page(b), { adapter: withConfig(adapterFor(PAGE), only, 1, true) });
    expect(read({ results: [...body.results].reverse() }).selectors).toEqual({ tried: 1, matched: 1 }); expect(read({ results: [body.results[0]] }).selectors).toEqual({ tried: 1, matched: 0 });
  });
});
