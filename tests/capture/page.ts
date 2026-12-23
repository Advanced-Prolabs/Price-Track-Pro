/** A made-up product page, as the extension would send it. It isn't a page of a real store, and says nothing about one. */
export interface Made { sku?: string; name?: string; cents?: number; structured?: boolean; url?: string; key?: string; extra?: object[]; body?: string }
export function madePage(o: Made = {}) {
  const sku = o.sku ?? "778899", name = o.name ?? `Makita DHP${sku.slice(0, 3)}T Drill`, dollars = (o.cents ?? 79900) / 100, url = o.url ?? `https://www.thegoodguys.com.au/product/made-up-drill-${sku}`, shown = `$${dollars.toFixed(2)}`;
  const ld = { "@context": "https://schema.org", "@type": "Product", name, sku, ...(o.structured === false ? {} : { offers: { "@type": "Offer", price: dollars, priceCurrency: "AUD", availability: "https://schema.org/InStock" } }) };
  return {
    url, html: `<!doctype html><html lang="en-AU"><head><title>${name}</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><header>Hello Samira</header><main><h1>${name}</h1><div class="product-price">${shown}</div><button>Add to cart</button>${o.body ?? ""}</main></body></html>`,
    rendered: [{ text: shown, context: shown, fontSize: 30, top: 200, struck: false, nearHeading: true }],
    network: [{ url: `https://api.thegoodguys.com.au/v2/prices/${sku}?currency=AUD`, method: "GET", status: 200, signedIn: false, removed: [], body: { data: { sku, name, [o.key ?? "sellPrice"]: dollars } } }, ...(o.extra ?? [])],
  };
}
