import * as cheerio from "cheerio";
import type { PriceCandidate } from "../domain/types.js";
import { parseAmountOnly, isKnownCurrency } from "./money.js";

/**
 * Structured-data price extraction (Schema.org).
 *
 * Priority: JSON-LD Product/Offer, then microdata (itemprop), then Open Graph
 * product metadata. Structured data describes the offer rather than the visible
 * price cluster, so it is the most reliable source when present. It is still
 * treated as a candidate and scored, never trusted blindly: pages frequently
 * publish several offers (variants, related products, an RRP).
 */

const PRICE_KEYS = ["price", "lowPrice", "highPrice", "priceSpecification"];
const CURRENCY_KEYS = ["priceCurrency", "currency", "priceCurrencyCode"];

interface JsonObject {
  [key: string]: unknown;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Collects @type values from a node, including nested lists. */
function typesOf(node: JsonObject): string[] {
  const raw = node["@type"];
  return asArray(raw as string | string[]).map((type) => String(type).replace(/^https?:\/\/schema\.org\//, ""));
}

function isProductType(types: string[]): boolean {
  return types.some((type) =>
    ["Product", "ProductGroup", "IndividualProduct", "ProductModel", "Vehicle", "Book", "Movie"].includes(type),
  );
}

function isOfferType(types: string[]): boolean {
  return types.some((type) => type.endsWith("Offer") || type === "AggregateOffer");
}

function availabilityFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.replace(/^https?:\/\/schema\.org\//, "");
  const map: Record<string, string> = {
    InStock: "In stock",
    LimitedAvailability: "Limited availability",
    OnlineOnly: "Available online only",
    InStoreOnly: "Available in store only",
    OutOfStock: "Out of stock",
    SoldOut: "Sold out",
    Discontinued: "Discontinued",
    PreOrder: "Pre-order",
    PreSale: "Pre-order",
    BackOrder: "Backorder",
    MadeToOrder: "Made to order",
  };
  return map[raw] ?? (raw.length > 0 ? raw : null);
}

function currencyFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim().toUpperCase();
  return isKnownCurrency(code) ? code : null;
}

function priceToNumber(value: unknown): number | null {
  if (typeof value === "number") return parseAmountOnly(value);
  if (typeof value === "string") return parseAmountOnly(value);
  return null;
}

/** Extracts every <script type="application/ld+json"> block, tolerating broken JSON. */
export function extractJsonLdBlocks(html: string): JsonObject[] {
  const $ = cheerio.load(html);
  const blocks: JsonObject[] = [];
  $('script[type="application/ld+json"]').each((_index, element) => {
    const text = $(element).text().trim();
    if (!text) return;
    try {
      const parsed: unknown = JSON.parse(text);
      for (const item of asArray(parsed)) {
        if (isObject(item)) blocks.push(item);
      }
    } catch {
      // Some retailers emit multiple JSON objects or trailing commas. Try a
      // tolerant recovery pass before giving up on the block.
      const recovered = recoverJsonObjects(text);
      for (const item of recovered) blocks.push(item);
    }
  });
  return blocks;
}

/** Last-resort JSON recovery: finds balanced top-level objects in a broken block. */
function recoverJsonObjects(text: string): JsonObject[] {
  const results: JsonObject[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const slice = text.slice(start, index + 1);
        try {
          const parsed: unknown = JSON.parse(slice);
          if (isObject(parsed)) results.push(parsed);
        } catch {
          /* not recoverable: skip this object */
        }
        start = -1;
      }
    }
  }
  return results;
}

/** Walks a JSON-LD graph looking for Product and Offer nodes. */
function walk(node: unknown, visit: (node: JsonObject, parent: JsonObject | null) => void, parent: JsonObject | null = null): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, parent);
    return;
  }
  if (!isObject(node)) return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (key === "@context") continue;
    if (Array.isArray(value) || isObject(value)) walk(value, visit, node);
  }
}

function offerCandidates(
  offer: JsonObject,
  context: { productName: string | null; fallbackCurrency: string | null; sourceUrl: string },
): PriceCandidate[] {
  const candidates: PriceCandidate[] = [];
  const types = typesOf(offer);
  const isAggregate = types.includes("AggregateOffer");

  const currency = currencyFrom(offer["priceCurrency"]) ?? currencyFrom(offer["currency"]) ?? context.fallbackCurrency;
  const availability = availabilityFrom(offer["availability"]);

  const add = (value: unknown, method: string, confidence: number, priceType: PriceCandidate["priceType"] = "current"): void => {
    const amount = priceToNumber(value);
    if (amount === null) return;
    candidates.push({
      amount,
      currency: currency ?? null,
      method,
      raw: `${method}: ${String(value)} ${currency ?? ""}`.trim(),
      confidence,
      priceType,
      eligible: true,
      reason: availability ? `availability=${availability}` : undefined,
    });
  };

  // An AggregateOffer with a highPrice is a range, not a single selling price.
  if (isAggregate) {
    // lowPrice is the best available price across offers; use it but score lower.
    add(offer["lowPrice"], "json_ld_aggregate_offer", 0.72);
  } else {
    add(offer["price"], "json_ld_offer", 0.95);
    if (offer["price"] === undefined) {
      add(offer["lowPrice"], "json_ld_offer_low_price", 0.75);
    }
  }

  // priceSpecification carries per-unit or list prices. Only take its "price"
  // when the offer has none of its own, and mark a "list" spec as RRP.
  for (const spec of asArray(offer["priceSpecification"])) {
    if (!isObject(spec)) continue;
    const specType = typesOf(spec).join(",");
    const isList = specType.includes("ListPrice") || specType.includes("StrikethroughPrice") || specType.includes("MSRP");
    if (isList) {
      const amount = priceToNumber(spec["price"]);
      if (amount !== null) {
        candidates.push({
          amount,
          currency: currencyFrom(spec["priceCurrency"]) ?? currency,
          method: "json_ld_list_price",
          raw: `listPrice: ${String(spec["price"])}`,
          confidence: 0.3,
          priceType: "rrp",
          eligible: false,
          reason: "list_price",
        });
      }
      continue;
    }
    if (offer["price"] === undefined && offer["lowPrice"] === undefined) {
      add(spec["price"], "json_ld_price_specification", 0.8);
    }
  }

  return candidates;
}

export interface StructuredExtraction {
  candidates: PriceCandidate[];
  productName: string | null;
  availability: string | null;
  rrp: number | null;
}

/** Extracts candidates from JSON-LD blocks already parsed out of the page. */
export function extractFromJsonLd(
  blocks: JsonObject[],
  context: { fallbackCurrency: string | null; sourceUrl: string },
): StructuredExtraction {
  const candidates: PriceCandidate[] = [];
  let productName: string | null = null;
  let availability: string | null = null;
  let rrp: number | null = null;

  // Prefer the element tagged as the main product; a page can describe related
  // products too.
  const mainProductIds = new Set<string>();
  const productOffers = new Map<string, JsonObject[]>();
  const productNodes: JsonObject[] = [];

  for (const block of blocks) {
    const graph = block["@graph"];
    const roots = asArray(graph).length > 0 ? asArray(graph) : [block];
    walk(roots, (node) => {
      const types = typesOf(node);
      if (isProductType(types)) {
        productNodes.push(node);
        const id = typeof node["@id"] === "string" ? node["@id"] : "";
        if (id) productNodes.push({ ...node, __id: id } as JsonObject);
      }
    });
  }

  // Pick the product node: prefer one with an offer, then one with a name.
  for (const node of productNodes) {
    const name = typeof node["name"] === "string" ? node["name"].trim() : null;
    const offers = asArray(node["offers"]).filter(isObject);
    const hasOffer = offers.length > 0;
    if (name && productName === null) productName = name;
    if (hasOffer) {
      for (const offer of offers) {
        const offerTypes = typesOf(offer);
        // Skip offers that belong to a different product.
        productOffers.set(name ?? "__anon__", [...(productOffers.get(name ?? "__anon__") ?? []), offer]);
        if (isOfferType(offerTypes) === false && offer["price"] === undefined) continue;
      }
    }
    const nodeAvailability = availabilityFrom(node["availability"]);
    if (nodeAvailability && availability === null) availability = nodeAvailability;
  }

  // Flatten: every product node contributes its offers.
  for (const node of productNodes) {
    const name = typeof node["name"] === "string" ? node["name"].trim() : null;
    const offers = asArray(node["offers"]).filter(isObject);
    const nodeCurrency = currencyFrom(node["priceCurrency"]) ?? context.fallbackCurrency;
    for (const offer of offers) {
      candidates.push(...offerCandidates(offer, { productName: name, fallbackCurrency: nodeCurrency, sourceUrl: context.sourceUrl }));
      const offerAvailability = availabilityFrom(offer["availability"]);
      if (offerAvailability && availability === null) availability = offerAvailability;
    }
    // Some pages put price directly on the Product node.
    if (offers.length === 0 && node["offers"] === undefined && node["price"] !== undefined) {
      const amount = priceToNumber(node["price"]);
      if (amount !== null) {
        candidates.push({
          amount,
          currency: currencyFrom(node["priceCurrency"]) ?? nodeCurrency,
          method: "json_ld_product_price",
          raw: `product.price: ${String(node["price"])}`,
          confidence: 0.85,
          priceType: "current",
          eligible: true,
        });
      }
    }
    if (rrp === null) {
      for (const offer of offers) {
        const specs = asArray(offer["priceSpecification"]).filter(isObject);
        for (const spec of specs) {
          const specType = typesOf(spec).join(",");
          if (specType.includes("ListPrice") || specType.includes("MSRP")) {
            rrp = priceToNumber(spec["price"]) ?? rrp;
          }
        }
      }
    }
  }

  return { candidates, productName, availability, rrp };
}

/** Microdata: itemprop="price", priceCurrency, availability, name. */
export function extractFromMicrodata(html: string, context: { fallbackCurrency: string | null }): StructuredExtraction {
  const $ = cheerio.load(html);
  const candidates: PriceCandidate[] = [];
  let availability: string | null = null;
  let productName: string | null = null;
  let rrp: number | null = null;

  // Search inside the Product scope when the page has one; otherwise the whole
  // document. A helper keeps the return type uniform.
  const productScope = $('[itemtype*="schema.org/Product"]').first();
  const scoped = productScope.length > 0;
  const query = (selector: string) => (scoped ? productScope.find(selector) : $(selector));

  const nameNode = query('[itemprop="name"]').first();
  if (nameNode.length > 0) productName = nameNode.text().trim() || nameNode.attr("content") || null;

  query('[itemprop="price"]').each((_index, element) => {
    const node = $(element);
    const rawValue = node.attr("content") ?? node.text().trim();
    const amount = parseAmountOnly(rawValue);
    if (amount === null) return;
    const prop = node.closest('[itemprop="offers"]').length > 0 ? "microdata_offer_price" : "microdata_price";
    candidates.push({
      amount,
      currency: null,
      method: prop,
      raw: `itemprop=price: ${rawValue}`,
      confidence: prop === "microdata_offer_price" ? 0.88 : 0.8,
      priceType: "current",
      eligible: true,
    });
  });

  const currencyNodes = query('[itemprop="priceCurrency"]');
  const currencyValue = currencyNodes.first().attr("content") ?? currencyNodes.first().text().trim();
  const currency = currencyFrom(currencyValue) ?? context.fallbackCurrency;

  query('[itemprop="availability"]').each((_index, element) => {
    const node = $(element);
    const raw = node.attr("href") ?? node.attr("content") ?? node.text().trim();
    const parsed = availabilityFrom(raw);
    if (parsed && availability === null) availability = parsed;
  });

  for (const candidate of candidates) {
    if (candidate.currency === null) candidate.currency = currency;
  }

  // A "list price" marked up in microdata is an RRP.
  query('[itemprop="listPrice"], [itemprop="priceValidUntil"]').each((_index, element) => {
    const value = parseAmountOnly($(element).attr("content") ?? $(element).text().trim());
    if (value !== null && rrp === null) rrp = value;
  });

  return { candidates, productName, availability, rrp };
}

/**
 * Open Graph and generic meta tags. Only used when no JSON-LD or microdata
 * price exists: og:price:amount is common on Shopify storefronts.
 */
export function extractFromMeta(html: string, context: { fallbackCurrency: string | null }): StructuredExtraction {
  const $ = cheerio.load(html);
  const candidates: PriceCandidate[] = [];

  const meta = (selector: string): string | null => {
    const node = $(selector).first();
    if (node.length === 0) return null;
    return node.attr("content")?.trim() ?? null;
  };

  const productName = meta('meta[property="og:title"]') ?? meta('meta[name="twitter:title"]');
  const priceAmount = meta('meta[property="product:price:amount"]') ?? meta('meta[name="product:price:amount"]');
  const priceCurrency = meta('meta[property="product:price:currency"]') ?? meta('meta[name="product:price:currency"]');
  const availability = meta('meta[property="product:availability"]') ?? meta('meta[name="product:availability"]');

  const currency = currencyFrom(priceCurrency) ?? context.fallbackCurrency;

  if (priceAmount) {
    const amount = parseAmountOnly(priceAmount);
    if (amount !== null) {
      candidates.push({
        amount,
        currency,
        method: "open_graph_product_price",
        raw: `product:price:amount ${priceAmount} ${priceCurrency ?? ""}`.trim(),
        confidence: 0.8,
        priceType: "current",
        eligible: true,
      });
    }
  }

  // Some pages only expose a raw "price" meta tag.
  if (candidates.length === 0) {
    const generic = meta('meta[property="og:price:amount"]') ?? meta('meta[name="price"]') ?? meta('meta[itemprop="price"]');
    if (generic) {
      const amount = parseAmountOnly(generic);
      if (amount !== null) {
        candidates.push({
          amount,
          currency,
          method: "meta_price",
          raw: `meta price ${generic}`,
          confidence: 0.6,
          priceType: "current",
          eligible: true,
        });
      }
    }
  }

  const availabilityText = availability ? availabilityFrom(availability) ?? (availability.length > 0 ? availability : null) : null;

  return { candidates, productName, availability: availabilityText, rrp: null };
}

export type { JsonObject };

export { PRICE_KEYS, CURRENCY_KEYS };
