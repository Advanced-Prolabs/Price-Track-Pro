import type { CheerioAPI } from "cheerio";
import { mergeIdentity, emptyIdentity, normaliseGtin } from "./identity";
import { normaliseCurrency, parsePriceValue } from "./money";
import type { Currency, PriceCandidate, PriceKind, ProductIdentity, StockStatus, VariantOption } from "./types";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (v == null ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | null => {
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return String(v);
  if (isObj(v)) return str(v.name ?? v["@value"] ?? v.url);
  return null;
};
const typesOf = (o: Json) => arr(o["@type"]).map((t) => String(t).replace(/^https?:\/\/schema\.org\//, ""));

export function parseStock(value: unknown): StockStatus {
  const v = String(value ?? "").replace(/^https?:\/\/schema\.org\//i, "").toLowerCase().replace(/[^a-z]/g, "");
  if (!v) return "unknown";
  if (/^(outofstock|soldout|discontinued|instoreonlyoutofstock|oos)$/.test(v)) return "out_of_stock";
  if (/^(preorder|presale)$/.test(v)) return "preorder";
  if (/^(backorder|madetoorder)$/.test(v)) return "backorder";
  if (/^limitedavailability$/.test(v)) return "limited";
  if (/^(instock|onlineonly|instoreonly|available|true)$/.test(v)) return "in_stock";
  return "unknown";
}

export interface StructuredData {
  found: boolean;
  identity: ProductIdentity;
  candidates: PriceCandidate[];
  stock: StockStatus;
  variants: VariantOption[];
  deliveryCents: number | null;
  notes: string[];
}

function parseLoose(text: string): unknown {
  const t = text.trim().replace(/^<!--|-->$/g, "").replace(/;\s*$/, "");
  try { return JSON.parse(t); } catch { /* retry below */ }
  // eslint-disable-next-line no-control-regex -- stray control characters are exactly what is removed here
  try { return JSON.parse(t.replace(/[\u0000-\u001f]+/g, " ").replace(/,\s*([}\]])/g, "$1")); } catch { return null; }
}

/** Collects top-level nodes and @graph members. Related products nested elsewhere are left out. */
function topNodes(doc: unknown): Json[] {
  const out: Json[] = [];
  for (const n of arr(doc)) {
    if (!isObj(n)) continue;
    if (Array.isArray(n["@graph"])) out.push(...n["@graph"].filter(isObj));
    out.push(n);
    if (isObj(n.mainEntity)) out.push(n.mainEntity);
  }
  return out;
}

function identityOf(n: Json): ProductIdentity {
  const gtins = ["gtin", "gtin14", "gtin13", "gtin12", "gtin8", "ean", "upc", "barcode"]
    .flatMap((k) => arr(n[k])).map(normaliseGtin).filter((g): g is string => !!g);
  const img = arr(n.image)[0];
  return {
    ...emptyIdentity(),
    name: str(n.name), brand: str(n.brand) ?? str(n.manufacturer), model: str(n.model), mpn: str(n.mpn),
    sku: str(n.sku) ?? str(n.productID), gtins: [...new Set(gtins)], colour: str(n.color), size: str(n.size),
    category: str(n.category), imageUrl: isObj(img) ? str(img.url ?? img.contentUrl) : str(img),
  };
}

function specKind(spec: Json): PriceKind {
  const pt = String(spec.priceType ?? "");
  if (/(ListPrice|StrikethroughPrice|SRP|MSRP|RegularPrice)/i.test(pt)) return "original";
  if (spec.validForMemberTier) return "member";
  if (spec.referenceQuantity || spec.billingDuration || spec.billingIncrement || /UnitPriceSpecification/.test(String(spec["@type"])) && spec.unitCode) return "instalment";
  if (/SalePrice/i.test(pt)) return "sale";
  return "current";
}

const expired = (o: Json, now: Date) => {
  const until = str(o.priceValidUntil) ?? str(o.validThrough);
  if (!until) return false;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59+10:00` : until);
  return Number.isFinite(t) && t < now.getTime();
};

function readOffers(raw: unknown, variantKey: string | null, out: StructuredData, now: Date) {
  const offers = arr(raw).filter(isObj);
  for (const o of offers) {
    const cur: Currency | null = normaliseCurrency(o.priceCurrency);
    const seller = str(o.seller);
    const used = /(Used|Refurbished|Damaged)Condition/.test(String(o.itemCondition ?? ""));
    const key = variantKey ?? null;
    const stock = parseStock(o.availability);
    if (stock !== "unknown" && out.stock === "unknown") out.stock = stock;
    const push = (v: unknown, kind: PriceKind, currency: Currency | null, evidence: string) => {
      const cents = parsePriceValue(v);
      if (cents) out.candidates.push({ amountCents: cents, currency: currency ?? cur, kind: used ? "used" : kind, source: "json_ld", evidence, variantKey: key, seller });
    };
    if (typesOf(o).includes("AggregateOffer")) {
      const lo = parsePriceValue(o.lowPrice), hi = parsePriceValue(o.highPrice);
      if (arr(o.offers).length) readOffers(o.offers, variantKey, out, now);
      else if (lo && (hi === null || hi === lo)) push(o.lowPrice, "current", null, "AggregateOffer.lowPrice");
      else if (lo) push(o.lowPrice, "range", null, "AggregateOffer.lowPrice");
      if (o.price != null) push(o.price, "current", null, "AggregateOffer.price");
      continue;
    }
    const specs = arr(o.priceSpecification).filter(isObj);
    if (expired(o, now)) out.notes.push("structured offer is past its valid-until date");
    if (o.price != null) push(o.price, "current", null, "Offer.price");
    const plain = specs.filter((s) => specKind(s) === "current");
    for (const s of specs) {
      const kind = specKind(s);
      if (kind === "current" && (o.price != null || plain.length > 1)) continue;
      push(s.price, kind, normaliseCurrency(s.priceCurrency), `priceSpecification.${kind}`);
    }
    for (const d of arr(o.shippingDetails).filter(isObj)) {
      const rate = isObj(d.shippingRate) ? parsePriceValue(d.shippingRate.value) : null;
      if (rate && out.deliveryCents === null) out.deliveryCents = rate;
    }
  }
}

export function readJsonLd($: CheerioAPI, now = new Date()): StructuredData {
  const out: StructuredData = { found: false, identity: emptyIdentity(), candidates: [], stock: "unknown", variants: [], deliveryCents: null, notes: [] };
  const nodes: Json[] = [];
  $('script[type*="ld+json"]').each((_, el) => { nodes.push(...topNodes(parseLoose($(el).text()))); });
  const products = nodes.filter((n) => typesOf(n).some((t) => /^(Product|ProductGroup|IndividualProduct|ProductModel|Vehicle|Book)$/.test(t)));
  if (!products.length) return out;
  // Several unrelated Products mean a listing page; take the one whose name matches the page heading.
  const h1 = $("h1").first().text().trim().toLowerCase();
  const main = products.find((p) => typesOf(p).includes("ProductGroup"))
    ?? products.find((p) => { const n = str(p.name)?.toLowerCase(); return !!n && !!h1 && (h1.includes(n) || n.includes(h1)); })
    ?? (new Set(products.map((p) => str(p.name))).size === 1 ? products.find((p) => p.offers) ?? products[0] : undefined);
  if (!main) { out.notes.push("several products in structured data and none matches the heading"); return out; }
  out.found = true;
  out.identity = identityOf(main);
  readOffers(main.offers, null, out, now);
  const variants = arr(main.hasVariant).filter(isObj);
  for (const v of variants) {
    const id = identityOf(v);
    const key = id.sku ?? id.gtins[0] ?? id.mpn ?? id.name;
    if (!key) continue;
    const sub: StructuredData = { ...out, candidates: [], stock: "unknown", notes: [] };
    readOffers(v.offers, key, sub, now);
    out.candidates.push(...sub.candidates);
    out.variants.push({
      key, label: [id.colour, id.size].filter(Boolean).join(" / ") || id.name || key,
      amountCents: sub.candidates.find((c) => c.kind === "current" || c.kind === "sale")?.amountCents ?? null, stock: sub.stock,
    });
  }
  if (variants.length) out.stock = "unknown";
  // One Product with several priced Offers and SKUs is another way retailers publish variants.
  const offers = arr(main.offers).filter(isObj).flatMap((o) => (typesOf(o).includes("AggregateOffer") ? arr(o.offers).filter(isObj) : [o]));
  if (!variants.length && offers.length > 1 && new Set(offers.map((o) => str(o.sku) ?? str(o.url))).size > 1) {
    out.candidates = [];
    for (const o of offers) {
      const key = str(o.sku) ?? str(o.url)!;
      if (!key) continue;
      const sub: StructuredData = { ...out, candidates: [], stock: "unknown", notes: [] };
      readOffers(o, key, sub, now);
      out.candidates.push(...sub.candidates);
      out.variants.push({ key, label: str(o.name) ?? key, amountCents: sub.candidates[0]?.amountCents ?? null, stock: sub.stock });
    }
  }
  return out;
}

export function readMicrodata($: CheerioAPI): StructuredData {
  const out: StructuredData = { found: false, identity: emptyIdentity(), candidates: [], stock: "unknown", variants: [], deliveryCents: null, notes: [] };
  const scope = $('[itemtype*="schema.org/Product"]').filter((_, el) => $(el).parents('[itemtype*="schema.org/Product"]').length === 0);
  if (scope.length !== 1) return out;
  out.found = true;
  const val = (sel: string) => { const e = scope.find(sel).first(); return e.length ? (e.attr("content") ?? e.attr("href") ?? e.text()).trim() || null : null; };
  out.identity = mergeIdentity(emptyIdentity(), {
    name: val('[itemprop="name"]'), brand: val('[itemprop="brand"] [itemprop="name"], [itemprop="brand"]'), model: val('[itemprop="model"]'),
    mpn: val('[itemprop="mpn"]'), sku: val('[itemprop="sku"]'),
    gtins: ["gtin13", "gtin14", "gtin12", "gtin8", "gtin"].map((k) => normaliseGtin(val(`[itemprop="${k}"]`))).filter((g): g is string => !!g),
  });
  const cur = normaliseCurrency(val('[itemprop="priceCurrency"]'));
  const prices = new Set<number>();
  scope.find('[itemprop="price"]').each((_, el) => { const c = parsePriceValue($(el).attr("content") ?? $(el).text()); if (c) prices.add(c); });
  for (const c of prices) out.candidates.push({ amountCents: c, currency: cur, kind: prices.size === 1 ? "current" : "range", source: "microdata", evidence: "itemprop=price" });
  out.stock = parseStock(val('[itemprop="availability"]'));
  return out;
}

export function readMeta($: CheerioAPI): StructuredData {
  const out: StructuredData = { found: false, identity: emptyIdentity(), candidates: [], stock: "unknown", variants: [], deliveryCents: null, notes: [] };
  const m = (...names: string[]) => { for (const n of names) { const v = $(`meta[property="${n}"],meta[name="${n}"]`).first().attr("content")?.trim(); if (v) return v; } return null; };
  const type = m("og:type") ?? "";
  out.found = /product/i.test(type) || !!m("product:price:amount", "og:price:amount");
  out.identity = mergeIdentity(emptyIdentity(), {
    name: m("og:title", "twitter:title"), brand: m("product:brand", "og:brand"), sku: m("product:retailer_item_id"),
    imageUrl: m("og:image:secure_url", "og:image"), gtins: [normaliseGtin(m("product:ean", "product:upc", "product:gtin"))].filter((g): g is string => !!g),
  });
  const cur = normaliseCurrency(m("product:price:currency", "og:price:currency"));
  const add = (v: string | null, kind: PriceKind, evidence: string) => { const c = parsePriceValue(v); if (c) out.candidates.push({ amountCents: c, currency: cur, kind, source: "meta", evidence }); };
  add(m("product:sale_price:amount"), "sale", "product:sale_price:amount");
  add(m("product:price:amount", "og:price:amount"), m("product:sale_price:amount") ? "original" : "current", "product:price:amount");
  add(m("product:original_price:amount"), "original", "product:original_price:amount");
  out.stock = parseStock(m("product:availability", "og:availability"));
  return out;
}
