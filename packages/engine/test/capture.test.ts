import { describe, expect, it } from "vitest";
import { agreed, analyseRequests, cleanCapture, cleanJson, cleanValue, extractFromPage, isPrivateKey, isProductRequest, readCapture, schemaOf, snapshot, stillReads, templateOf, emptyIdentity, type CapturedPage } from "../src";
import { FIXTURES } from "./fixtures";

const URL0 = "https://www.shop.com.au/product/espresso-machine-778899";
const html = (body: string, head = "") => `<!doctype html><html lang="en-AU"><head><title>x</title>${head}</head><body>${body}</body></html>`;
const take = (raw: object) => cleanCapture({ url: URL0, html: html("<main><h1>Breville Barista BES870 Espresso</h1><button>Add to cart</button></main>"), rendered: [], network: [], ...raw })!;

describe("what leaves the browser", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  it("removes private fields and keeps product fields that sound alike", () => {
    for (const k of ["password", "accessToken", "session_id", "customerEmail", "firstName", "shippingAddress", "cartId", "creditCard", "X-Auth", "userId"]) expect(isPrivateKey(k), k).toBe(true);
    for (const k of ["price", "memberPrice", "productCard", "discount", "sku", "gtin", "name", "availability", "wasPrice", "variants", "scoreboard"]) expect(isPrivateKey(k), k).toBe(false);
    expect(cleanJson({ product: { sku: "1", price: 5, token: "a", owner: { email: "a@b.com" } }, customer: { price: 1 } })).toEqual({ product: { sku: "1", price: 5, owner: {} } });
  });
  it("removes people and codes from text, and leaves barcodes and model numbers", () => {
    expect(cleanValue(`Mail jo@home.com.au or 0412 345 678, card 4111 1111 1111 1111, ${jwt}`)).toBe("Mail [email] or [phone], card [number], [code]");
    expect(cleanValue("9312432029001 / BES870BSS / 0012345678905 / $1,299.00")).toBe("9312432029001 / BES870BSS / 0012345678905 / $1,299.00");
    expect(cleanValue("https://shop.com.au/a/b?token=abc#x")).toBe("https://shop.com.au/a/b");
    expect(cleanValue("breville-the-barista-express-espresso-machine-bes870-black")).toContain("bes870");
  });
  it("keeps a store's own number that looks like a phone number, only where a field says what it is", () => {
    expect(cleanJson({ sku: "0284074100", productId: "0412345678", name: "Call 0412345678", contact: "0412345678" })).toEqual({ sku: "0284074100", productId: "0412345678", name: "Call [phone]", contact: "[phone]" });
    const p = take({ html: html('<h1>Drill</h1><span itemprop="sku">0284074100</span><i data-sku="0284074100"></i><meta itemprop="gtin" content="0284074100"><p>0284074100</p>') });
    expect(p.html.match(/0284074100/g)).toHaveLength(3); expect(p.html).toContain("<p>[phone]</p>");
  });
  it("leaves nothing personal in a page that is full of it", () => {
    const secret = ["Samira", "jo@home.com.au", jwt, "0412345678", "hunter2", "sess-998877665544", "42 Smith St"];
    const p = take({
      html: html(`<header><div class="user">Hello Samira</div></header><div class="minicart">Kettle for Samira</div><main><!-- ${jwt} --><h1>Breville BES870 Espresso</h1><div class="price">$799</div><form action="/cart/add?token=${jwt}"><input name="email" value="jo@home.com.au"><input type="hidden" name="csrf" value="sess-998877665544"><textarea>42 Smith St</textarea><button data-token="${jwt}" onclick="x('${jwt}')">Add to cart</button></form><a href="/product/x?session=sess-998877665544">x</a><p>Contact jo@home.com.au</p></main>`,
        `<meta name="csrf-token" content="sess-998877665544"><script>window.__STATE__ = ${JSON.stringify({ customer: { name: "Samira", phone: "0412345678" }, session: jwt, product: { name: "Breville BES870 Espresso", sku: "778899", price: 799 } })}; var password = "hunter2";</script>`),
      network: [{ url: `https://api.shop.com.au/v1/products/778899?session=sess-998877665544&store=${jwt}`, status: 200, signedIn: true, body: { product: { name: "Breville BES870 Espresso", sku: "778899", price: 799 }, user: { name: "Samira" }, note: "jo@home.com.au" } }],
      cookies: "sess-998877665544", headers: { authorization: jwt },
    }), all = JSON.stringify(p);
    for (const s of secret) expect(all, s).not.toContain(s);
    expect(p.network[0]).toMatchObject({ url: "https://api.shop.com.au/v1/products/778899", signedIn: true, removed: ["session", "store"], body: { product: { sku: "778899", price: 799 } } });
    expect(readCapture(p)).toMatchObject({ status: "probable", amountCents: 79900 });
  });
  it("never keeps requests about people, buying or advertising", () => {
    const ok = (u: string, m?: string) => isProductRequest(u, URL0, m);
    for (const u of ["https://api.shop.com.au/v1/products/1", "https://www.shop.com.au/products/x.js", "https://cdn.other.com/catalog/prices.json"]) expect(ok(u), u).toBe(true);
    for (const u of ["https://api.shop.com.au/cart.js", "https://api.shop.com.au/v1/account/orders", "https://api.shop.com.au/auth/token", "https://ads.example.com/hello", "http://api.shop.com.au/products", "https://api.shop.com.au/checkout/1"]) expect(ok(u), u).toBe(false);
    expect(ok("https://api.shop.com.au/graphql", "POST")).toBe(true); expect(ok("https://api.shop.com.au/subscribe", "POST")).toBe(false);
  });
  it("refuses what isn't a page", () => {
    for (const x of [null, 5, {}, { url: "http://a.com", html: "" }, { url: "nope", html: "" }, { url: URL0, html: 5 }]) expect(cleanCapture(x)).toBeNull();
  });
  it("gives the same result when it is run a second time", () => { const p = take({ network: [{ url: "https://api.shop.com.au/p/778899?x=secretvalue", body: { name: "Breville Barista BES870 Espresso", price: 799 } }] }); expect(cleanCapture(p)).toEqual(p); });
});

describe("reading a captured page", () => {
  // Cleaning may not change what a page says. Refused and missing pages never reach a capture.
  for (const f of FIXTURES.filter((f) => !f.status && !f.headers && !["blocked"].includes(String(f.expect.status)))) it(`reads as before: ${f.id}`, () => {
    const page = { url: f.url ?? "https://shop.example.com.au/product/item", html: f.html, rendered: f.rendered ?? [], network: (f.networkJson ?? []).map((n) => ({ ...n, status: 200 })) };
    const before = extractFromPage({ ...snapshot({ ...page, network: [] }), networkJson: f.networkJson ?? [] }, { variantKey: f.variantKey }), after = readCapture(cleanCapture(page)!, { variantKey: f.variantKey });
    expect({ status: after.status, cents: after.amountCents, was: after.originalCents, member: after.memberCents, stock: after.stock }).toEqual({ status: before.status, cents: before.amountCents, was: before.originalCents, member: before.memberCents, stock: before.stock });
  });
});

const sure = (p: CapturedPage) => agreed(readCapture(p), 79900);
describe("a page whose price is spread over several answers", () => {
  // The page itself names the product. One answer has the price, another the old price, a third the stock.
  const id = { name: "Breville Barista BES870 Espresso", sku: "778899" };
  const page = (o: object = {}): CapturedPage => take({
    html: html(`<main><h1>${id.name}</h1><div class="product-price">$799</div><button>Add to cart</button></main>`, `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", ...id })}</script>`),
    network: [
      { url: "https://api.shop.com.au/v2/prices/778899?currency=AUD", status: 200, body: { data: { sku: "778899", sellPrice: 799 } } },
      { url: "https://api.shop.com.au/v2/details?id=778899", status: 200, body: { data: { sku: "778899", name: id.name, wasPrice: 999 } } },
      { url: "https://api.shop.com.au/v2/stock/778899", status: 200, body: { sku: "778899", availability: "InStock" } },
      { url: "https://www.shop.com.au/api/session/778899", status: 200, body: { sku: "778899", price: 1 } },
      { url: "https://api.shop.com.au/v2/recommended", status: 200, body: { items: [{ sku: "1", name: "Kettle", price: 799 }] } },
    ], ...o,
  });
  it("puts them together", () => { const p = page(), r = readCapture(p); expect(p.network).toHaveLength(4); expect(r).toMatchObject({ status: "probable", amountCents: 79900, originalCents: 99900 }); expect(r.confidence.signals.map((s) => s.source)).toContain("network"); expect(agreed(r, 79900).status).toBe("confirmed"); expect(agreed(r, 5000).status).toBe("probable"); });
  it("knows which request holds what, and describes it without values", () => {
    const p = page(), e = analyseRequests(p, sure(p));
    expect(e.map((x) => x.path)).toEqual(["/v2/prices/{sku}", "/v2/details", "/v2/stock/{sku}"]);
    expect(e[0]).toMatchObject({ host: "api.shop.com.au", own: true, template: "https://api.shop.com.au/v2/prices/{sku}?currency=AUD", signedIn: false, sessionKeys: false, fields: expect.arrayContaining([{ field: "price", path: "data.sellPrice", unit: "dollars", agrees: true }]) });
    expect(e[1]!.template).toBe("https://api.shop.com.au/v2/details?id={sku}"); expect(e[1]!.fields.some((f) => f.field === "price")).toBe(false);
    expect(JSON.stringify(e)).not.toMatch(/799|778899|Breville/);
    expect(stillReads(p, e[0]!, sure(p))).toBe(true);
    const changed = page({ network: [{ url: "https://api.shop.com.au/v2/prices/778899?currency=AUD", status: 200, body: { data: { sku: "778899", amounts: { now: 799 } } } }] }); expect(stillReads(changed, e[0]!, sure(changed))).toBe(false); expect(stillReads(page({ network: [] }), e[0]!, sure(p))).toBeNull();
  });
  it("marks a request that depends on a sign-in or a session, and offers no address for it", () => {
    const p = page({ network: [{ url: "https://api.shop.com.au/v2/prices/778899?sessionKey=abc123", status: 200, signedIn: true, body: { sku: "778899", price: 799 } }] }), [e] = analyseRequests(p, sure(p));
    expect(e).toMatchObject({ signedIn: true, sessionKeys: true, template: null, keys: ["sessionKey"] });
  });
});

it("describes an answer by names and kinds only", () => { expect(schemaOf({ a: { b: [{ c: 5, d: "x" }] }, "123456": { e: true }, f: null })).toEqual({ "a.b": "list", "a.b.*.c": "number", "a.b.*.d": "string", "#.e": "boolean", f: "empty" }); });
it("finds the product number in an address, and nothing else", () => {
  const id = { ...emptyIdentity(), sku: "AB12", gtins: ["09312432029001"] };
  expect(templateOf("https://x.com/p/ab12.json?ean=9312432029001&n=5", id, "https://x.com/shop/kettle")).toEqual({ template: "https://x.com/p/{sku}.json?ean={gtin}&n=5", path: "/p/{sku}.json" });
  expect(templateOf("https://x.com/products/kettle.js", id, "https://x.com/products/kettle").template).toBe("https://x.com/products/{slug}.js");
  expect(templateOf("https://x.com/all", id, "https://x.com/shop/kettle").template).toBeNull();
});
