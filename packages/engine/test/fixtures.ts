import type { ObservationStatus, PageSnapshot, RenderedPrice, StockStatus } from "../src";

/**
 * Hand-written pages that copy common shop page structures. They are not captures of real
 * retailers, so results on them say nothing about accuracy on live sites.
 */
export interface Fixture {
  id: string;
  covers: string;
  html: string;
  url?: string;
  status?: number;
  headers?: Record<string, string>;
  rendered?: RenderedPrice[];
  networkJson?: { url: string; body: unknown }[];
  variantKey?: string;
  expect: {
    status: ObservationStatus | ObservationStatus[];
    cents: number | null;
    originalCents?: number | null;
    memberCents?: number | null;
    currency?: string | null;
    stock?: StockStatus;
    reason?: string | null;
  };
}

const page = (title: string, head: string, body: string) => `<!doctype html><html lang="en-AU"><head><title>${title}</title>${head}</head><body><header><nav><a>Free delivery over $99</a></nav></header><main>${body}</main><footer>Gift cards from $20</footer></body></html>`;
const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const coffee = { "@context": "https://schema.org", "@type": "Product", name: "De'Longhi Eletta Explore ECAM45086T", brand: { "@type": "Brand", name: "De'Longhi" }, model: "ECAM45086T", sku: "123456" };
const offer = (price: unknown, extra = {}) => ({ "@type": "Offer", price, priceCurrency: "AUD", availability: "https://schema.org/InStock", ...extra });
const cart = "<button>Add to cart</button>";

export const FIXTURES: Fixture[] = [
  { id: "plain", covers: "structured and visible price agree",
    html: page("Coffee", ld({ ...coffee, offers: offer("1299.00") }), `<h1>De'Longhi Eletta Explore ECAM45086T</h1><div class="price">$1,299</div>${cart}`),
    expect: { status: "confirmed", cents: 129900, originalCents: null, currency: "AUD", stock: "in_stock" } },
  { id: "was-now", covers: "sale with an old price and a saving",
    html: page("Coffee", ld({ ...coffee, offers: offer(1299) }), `<h1>De'Longhi Eletta Explore ECAM45086T</h1><div><span>Was $1,599</span> <span class="now">Now $1,299</span> <span>Save $300</span></div>${cart}`),
    expect: { status: "confirmed", cents: 129900, originalCents: 159900 } },
  { id: "stale-structured", covers: "structured data still shows the old price",
    html: page("Coffee", ld({ ...coffee, offers: offer(1599) }), `<h1>De'Longhi Eletta Explore ECAM45086T</h1><div><del>$1,599</del> <span class="sale-price">$1,299</span></div>${cart}`),
    expect: { status: ["unverified", "probable"], cents: 129900, originalCents: 159900 } },
  { id: "instalments", covers: "instalment and finance amounts beside the price",
    html: page("TV", ld({ "@type": "Product", name: "Samsung QA65Q70D 65 inch TV", brand: "Samsung", offers: offer("1995") }), `<h1>Samsung QA65Q70D 65 inch TV</h1><p>or 4 payments of $498.75 with Afterpay</p><p>From $19.95 per week</p><div class="price">$1,995</div><p>$55 a month</p>${cart}`),
    expect: { status: "confirmed", cents: 199500 } },
  { id: "delivery", covers: "delivery charge is not the price",
    html: page("Mug", ld({ "@type": "Product", name: "Glass Mug", offers: offer("24.95") }), `<h1>Glass Mug</h1><div>Delivery from $9.95</div><div class="product-price">$24.95</div>${cart}`),
    expect: { status: "confirmed", cents: 2495 } },
  { id: "sup-cents", covers: "cents in superscript",
    html: page("Mug", ld({ "@type": "Product", name: "Glass Mug", offers: offer("24.95") }), `<h1>Glass Mug</h1><div class="product-price">$24<sup>95</sup></div>${cart}`),
    expect: { status: "confirmed", cents: 2495 } },
  { id: "member", covers: "member-only price is recorded separately",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<h1>Makita DHP486Z Drill</h1><div class="price">$249</div><div>Member price $219</div>${cart}`),
    expect: { status: "confirmed", cents: 24900, memberCents: 21900 } },
  { id: "related", covers: "cheaper product in a carousel",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<div><h1>Makita DHP486Z Drill</h1><div class="price">$249</div>${cart}</div><section class="related-products"><div class="price">$39</div><div class="price">$59</div></section>`),
    expect: { status: "confirmed", cents: 24900 } },
  { id: "price-range", covers: "only a range is published",
    html: page("Shirt", ld({ "@type": "Product", name: "Linen Shirt", offers: { "@type": "AggregateOffer", lowPrice: 49, highPrice: 89, priceCurrency: "AUD" } }), `<h1>Linen Shirt</h1><div>$49 - $89</div>${cart}`),
    expect: { status: "extraction_failed", cents: null, reason: "no_price" } },
  { id: "conflict", covers: "structured and visible prices disagree",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<h1>Makita DHP486Z Drill</h1><div class="product-price">$279</div>${cart}`),
    expect: { status: "unverified", cents: 24900, reason: "ambiguous_price" } },
  { id: "structured-only", covers: "one signal is never enough",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<h1>Makita DHP486Z Drill</h1><div id="app"></div>`),
    expect: { status: "unverified", cents: 24900 } },
  { id: "js-rendered", covers: "price appears only after rendering",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<h1>Makita DHP486Z Drill</h1><div id="app"></div>`),
    rendered: [{ text: "$249", context: "Our price $249 inc GST", fontSize: 32, top: 200, struck: false, nearHeading: true }],
    expect: { status: "confirmed", cents: 24900 } },
  { id: "next-data", covers: "embedded page state, with an unrelated product in it",
    html: page("Drill", `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { product: { name: "Makita DHP486Z Drill", sku: "D1", price: 249, wasPrice: 299 }, recommended: [{ name: "Makita Battery", sku: "B1", price: 99 }] } })}</script>${ld({ "@type": "Product", sku: "D1", name: "Makita DHP486Z Drill", offers: offer("249") })}`, `<h1>Makita DHP486Z Drill</h1>`),
    expect: { status: "probable", cents: 24900, originalCents: 29900 } },
  { id: "network", covers: "price arrives in a page request",
    html: page("Drill", "", `<h1>Makita DHP486Z Drill</h1>${cart}`),
    networkJson: [{ url: "https://shop.example.com.au/api/p/1", body: { name: "Makita DHP486Z Drill", pricing: { now: 249, was: 299 } } }],
    rendered: [{ text: "$249.00", context: "$249.00", fontSize: 30, top: 180, struck: false, nearHeading: true }],
    expect: { status: "probable", cents: 24900, originalCents: 29900 } },
  { id: "shopify-variant", covers: "chosen variant with its own price",
    url: "https://shop.example.com.au/products/phone?variant=222", variantKey: "222",
    html: page("Phone", `<script type="application/json" id="ProductJson">${JSON.stringify({ title: "Acme Phone X200", handle: "phone", price: 99900, variants: [{ id: 111, title: "128GB", price: 99900, available: true }, { id: 222, title: "256GB", price: 119900, compare_at_price: 129900, available: false }] })}</script>${ld({ "@type": "ProductGroup", name: "Acme Phone X200", hasVariant: [{ "@type": "Product", sku: "111", name: "Acme Phone X200 128GB", offers: offer("999") }, { "@type": "Product", sku: "222", name: "Acme Phone X200 256GB", offers: offer("1199", { availability: "https://schema.org/OutOfStock" }) }] })}`, `<h1>Acme Phone X200</h1><div class="price">$1,199</div>`),
    expect: { status: "confirmed", cents: 119900, originalCents: 129900, stock: "out_of_stock" } },
  { id: "shopify-meta", covers: "Shopify page analytics give the price in cents, on a variant only",
    html: page("Cable", `<script>window.ShopifyAnalytics = window.ShopifyAnalytics || {}; var meta = ${JSON.stringify({ product: { id: 71, gid: "gid://shopify/Product/71", vendor: "Acme", type: "Cables", handle: "acme-cable-c200", variants: [{ id: 711, price: 3995, name: "Acme Cable C200", public_title: null, sku: "C200-1" }], remote: false }, page: { pageType: "product" } })};</script>${ld({ "@type": "Product", name: "Acme Cable C200", sku: "C200-1", offers: offer("39.95") })}`, `<h1>Acme Cable C200</h1><div class="price">$39.95</div>${cart}`),
    expect: { status: "confirmed", cents: 3995, originalCents: null } },
  { id: "shopify-meta-variants", covers: "Shopify page analytics with several variants, one chosen", variantKey: "812",
    html: page("Phone", `<script>var meta = ${JSON.stringify({ product: { id: 81, gid: "gid://shopify/Product/81", vendor: "Acme", variants: [{ id: 811, price: 99900, name: "Acme Phone X200 - 128GB", sku: "811" }, { id: 812, price: 119900, name: "Acme Phone X200 - 256GB", sku: "812" }] } })};</script>${ld({ "@type": "ProductGroup", name: "Acme Phone X200", hasVariant: [{ "@type": "Product", sku: "811", name: "Acme Phone X200 128GB", offers: offer("999") }, { "@type": "Product", sku: "812", name: "Acme Phone X200 256GB", offers: offer("1199") }] })}`, `<h1>Acme Phone X200</h1><div class="price">$1,199</div>${cart}`),
    expect: { status: "confirmed", cents: 119900 } },
  { id: "variant-needed", covers: "variants priced differently and none chosen",
    html: page("Phone", ld({ "@type": "ProductGroup", name: "Acme Phone X200", hasVariant: [{ "@type": "Product", sku: "111", offers: offer("999") }, { "@type": "Product", sku: "222", offers: offer("1199") }] }), `<h1>Acme Phone X200</h1><div class="price">$999</div>${cart}`),
    expect: { status: ["probable", "unverified"], cents: 99900, reason: "variant_required" } },
  { id: "variant-gone", covers: "the chosen variant is no longer listed", variantKey: "333",
    html: page("Phone", ld({ "@type": "ProductGroup", name: "Acme Phone X200", hasVariant: [{ "@type": "Product", sku: "111", offers: offer("999") }, { "@type": "Product", sku: "222", offers: offer("1199") }] }), `<h1>Acme Phone X200</h1><div class="price">$999</div>${cart}`),
    expect: { status: "extraction_failed", cents: null, reason: "variant_not_found" } },
  { id: "usd", covers: "a page priced in US dollars",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249", { priceCurrency: "USD" }) }), `<h1>Makita DHP486Z Drill</h1><div class="price">US$249</div>${cart}`),
    expect: { status: "confirmed", cents: 24900, currency: "USD" } },
  { id: "unknown-currency", covers: "no currency and not an Australian site", url: "https://shop.example.com/p/1",
    html: `<html lang="en"><head>${ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: { "@type": "Offer", price: "249" } })}</head><body><main><h1>Makita DHP486Z Drill</h1><div class="price">$249</div>${cart}</main></body></html>`,
    expect: { status: "unverified", cents: 24900, currency: null } },
  { id: "sold-out", covers: "sold out with no price",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill" }), `<h1>Makita DHP486Z Drill</h1><p>Sold out</p><button disabled>Add to cart</button>`),
    expect: { status: "product_unavailable", cents: null, stock: "out_of_stock" } },
  { id: "stock-disagrees", covers: "data that says sold out on a page that still sells it",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249", { availability: "https://schema.org/OutOfStock" }) }), `<h1>Makita DHP486Z Drill</h1><div class="price">$249</div>${cart}`),
    expect: { status: "confirmed", cents: 24900, stock: "unknown" } },
  { id: "placeholder", covers: "zero price while out of stock",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("0.00", { availability: "OutOfStock" }) }), `<h1>Makita DHP486Z Drill</h1><div class="price">$0.00</div>`),
    expect: { status: "product_unavailable", cents: null, stock: "out_of_stock" } },
  { id: "microdata", covers: "older markup",
    html: page("Drill", "", `<div itemscope itemtype="http://schema.org/Product"><h1 itemprop="name">Makita DHP486Z Drill</h1><div itemprop="offers" itemscope itemtype="http://schema.org/Offer"><meta itemprop="priceCurrency" content="AUD"><span itemprop="price" content="249.00" class="price">$249.00</span></div>${cart}</div>`),
    expect: { status: "confirmed", cents: 24900 } },
  { id: "meta-sale", covers: "Open Graph sale price",
    html: page("Drill", `<meta property="og:type" content="product"><meta property="product:price:amount" content="299"><meta property="product:sale_price:amount" content="249"><meta property="product:price:currency" content="AUD">`, `<h1>Makita DHP486Z Drill</h1><div>Was $299 Now $249</div>${cart}`),
    expect: { status: "confirmed", cents: 24900, originalCents: 29900 } },
  { id: "bundle-coupon", covers: "bundle, coupon and trade-in amounts",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: offer("249") }), `<h1>Makita DHP486Z Drill</h1><p>Bundle price $399</p><p>$229 with code SAVE20</p><p>Trade-in up to $50</p><div class="price">$249</div>${cart}`),
    expect: { status: "confirmed", cents: 24900 } },
  { id: "refurbished", covers: "a used offer beside the new one",
    html: page("Drill", ld({ "@type": "Product", name: "Makita DHP486Z Drill", offers: [offer("249", { itemCondition: "https://schema.org/NewCondition" }), offer("149", { itemCondition: "https://schema.org/UsedCondition" })] }), `<h1>Makita DHP486Z Drill</h1><div class="price">$249</div><div>Refurbished from $149</div>${cart}`),
    expect: { status: "confirmed", cents: 24900 } },
  { id: "category", covers: "a category page, not a product",
    html: page("Drills", "", `<h1>Drills</h1><ul><li>Drill A $99</li><li>Drill B $149</li></ul>`),
    expect: { status: "extraction_failed", cents: null, reason: "not_a_product_page" } },
  { id: "challenge", covers: "a CAPTCHA page", status: 200, html: `<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>`, expect: { status: "blocked", cents: null, reason: "challenge" } },
  { id: "forbidden", covers: "access refused", status: 403, html: "<html><body>Forbidden</body></html>", expect: { status: "blocked", cents: null, reason: "access_denied" } },
  { id: "rate-limited", covers: "too many requests", status: 429, headers: { "retry-after": "120" }, html: "", expect: { status: "blocked", cents: null, reason: "rate_limited" } },
  { id: "gone", covers: "product removed", status: 404, html: "<html><title>Not found</title></html>", expect: { status: "product_unavailable", cents: null, reason: "not_found" } },
  { id: "server-error", covers: "retailer outage", status: 503, html: "<html>Maintenance</html>", expect: { status: "extraction_failed", cents: null, reason: "server_error" } },
];

export const snapshot = (f: Fixture): PageSnapshot => ({
  url: f.url ?? "https://shop.example.com.au/p/1", finalUrl: f.url ?? "https://shop.example.com.au/p/1", status: f.status ?? 200,
  headers: f.headers ?? {}, html: f.html, networkJson: f.networkJson ?? [], rendered: f.rendered ?? [], method: f.rendered ? "browser" : "static",
});
