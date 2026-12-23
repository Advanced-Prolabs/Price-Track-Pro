import * as cheerio from "cheerio";
import { emptyIdentity, normaliseGtin } from "./identity";
import { emptyResult } from "./extract";
import { normaliseCurrency, parsePriceValue } from "./money";
import { parseStock } from "./structured";
import type { Currency, ExtractionResult, StockStatus } from "./types";

/** One product from a feed or a data provider. */
export interface FeedItem { url: string | null; id: string | null; gtin: string | null; mpn: string | null; title: string | null; brand: string | null; imageUrl: string | null; cents: number; currency: Currency; originalCents: number | null; stock: StockStatus }
export type FeedFormat = "csv" | "xml" | "json";
/** Which column or field holds what. Google's product feed names are used when nothing is given. */
export type FeedMapping = Partial<Record<"url" | "id" | "gtin" | "mpn" | "title" | "brand" | "image" | "price" | "sale_price" | "currency" | "availability" | "items" | /** Set for an approved request of a store's own pages: "dollars" or "cents". */ "unit", string>>;
export interface FeedResult { items: FeedItem[]; skipped: number; problems: string[] }

const NAMES: Record<Exclude<keyof FeedMapping, "items" | "unit">, string[]> = {
  url: ["link", "canonical_link", "url", "product_url", "producturl", "deep_link", "merchant_deep_link"], id: ["id", "sku", "product_id", "merchant_product_id"], gtin: ["gtin", "ean", "barcode", "upc", "product_gtin"],
  mpn: ["mpn", "model_number", "model", "manufacturer_part_number"], title: ["title", "name", "product_name"], brand: ["brand", "brand_name", "manufacturer"], image: ["image_link", "image", "image_url", "merchant_image_url"],
  price: ["price", "search_price", "current_price", "retail_price"], sale_price: ["sale_price", "special_price"], currency: ["currency", "currency_code", "price_currency"], availability: ["availability", "in_stock", "stock_status", "stock"],
};
export const MAX_ITEMS = 200_000;

export function parseFeed(text: string, format: FeedFormat, mapping: FeedMapping = {}, currency: Currency | null = null): FeedResult {
  const problems: string[] = []; let rows: Record<string, unknown>[];
  try { rows = format === "csv" ? csv(text) : format === "xml" ? xml(text) : json(text, mapping.items); } catch (e) { return { items: [], skipped: 0, problems: [`the file could not be read: ${(e as Error).message}`.slice(0, 200)] }; }
  if (!rows.length) problems.push("the file has no products");
  if (rows.length > MAX_ITEMS) { problems.push(`only the first ${MAX_ITEMS} products were read`); rows = rows.slice(0, MAX_ITEMS); }
  const items: FeedItem[] = []; let noPrice = 0, noKey = 0, noCurrency = 0;
  for (const r of rows) {
    const x = readItem(r, mapping, currency); if (typeof x !== "string") { items.push(x); continue; }
    if (x === "price") noPrice++; else if (x === "currency") noCurrency++; else noKey++;
  }
  if (noPrice) problems.push(`${noPrice} without a price`); if (noCurrency) problems.push(`${noCurrency} without a currency`); if (noKey) problems.push(`${noKey} without an address or barcode`);
  return { items, skipped: noPrice + noKey + noCurrency, problems };
}

/** Reads one product, or says which part is missing. */
export function readItem(row: Record<string, unknown>, mapping: FeedMapping = {}, fallback: Currency | null = null): FeedItem | "price" | "currency" | "key" {
  const low = new Map(Object.entries(row).map(([k, v]) => [k.toLowerCase().replace(/^g:/, "").trim(), v]));
  const get = (k: Exclude<keyof FeedMapping, "items" | "unit">): string | null => { const m = mapping[k]; const v = m ? (m.includes(".") ? dig(row, m) : row[m] ?? low.get(m.toLowerCase())) : NAMES[k].map((n) => low.get(n)).find((x) => x !== undefined && x !== ""); return v === undefined || v === null || typeof v === "object" ? null : String(v).trim() || null; };
  const full = get("price"), sale = get("sale_price"), a = amount(full), b = amount(sale), cents = b && (!a || b < a) ? b : a; if (!cents) return "price";
  const cur = normaliseCurrency(get("currency")) ?? normaliseCurrency(/\b([A-Z]{3})\b/.exec(`${full} ${sale}`)?.[1]) ?? fallback; if (!cur) return "currency";
  const link = get("url"), url = link && /^https?:\/\//i.test(link) ? link : null, gtin = normaliseGtin(get("gtin")); if (!url && !gtin) return "key";
  const av = get("availability"), image = get("image");
  return { url, id: get("id"), gtin, mpn: get("mpn"), title: get("title"), brand: get("brand"), imageUrl: image && /^https:\/\//i.test(image) ? image : null, cents, currency: cur, originalCents: a && a > cents ? a : null, stock: av === "1" || /^(yes|y)$/i.test(av ?? "") ? "in_stock" : av === "0" || /^(no|n|false)$/i.test(av ?? "") ? "out_of_stock" : parseStock(av) };
}
const amount = (v: string | null) => (v === null ? null : parsePriceValue(v.replace(/\b[A-Z]{3}\b/g, "").trim()));
const dig = (v: unknown, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (typeof o === "object" && o !== null && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined), v);

/** Reads comma, tab, semicolon or bar separated text, with quoted fields. */
function csv(text: string): Record<string, string>[] {
  const t = text.replace(/^\uFEFF/, ""), first = t.slice(0, t.search(/\r?\n/) + 1 || undefined), sep = ["\t", "|", ";", ","].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = []; let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (quoted) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c; }
    else if (c === '"' && !cell) quoted = true; else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell.replace(/\r$/, "")); cell = ""; if (row.length > 1 || row[0]) rows.push(row); row = []; if (rows.length > MAX_ITEMS + 1) break; } else cell += c;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  const head = (rows.shift() ?? []).map((h) => h.trim()); if (head.length < 2) throw new Error("no column names were found");
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
function xml(text: string): Record<string, string>[] {
  const $ = cheerio.load(text, { xml: true }), nodes = $("item").length ? $("item") : $("entry").length ? $("entry") : $("product");
  return nodes.toArray().slice(0, MAX_ITEMS + 1).map((n) => { const o: Record<string, string> = {}; $(n).children().each((_, c) => { const k = "tagName" in c ? c.tagName : ""; if (k && !(k in o)) o[k] = $(c).text().trim() || $(c).attr("href") || ""; }); return o; });
}
function json(text: string, path?: string): Record<string, unknown>[] {
  const v: unknown = JSON.parse(text), at = path ? dig(v, path) : Array.isArray(v) ? v : ["products", "items", "data", "results"].map((k) => dig(v, k)).find(Array.isArray); if (!Array.isArray(at)) throw new Error("no list of products was found");
  return at.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
}

/** A reading made from a feed or a provider's answer. It passes the same checks as any other price. */
export function resultFromItem(url: string, i: FeedItem, by: { id: string; name: string; feed: boolean }): ExtractionResult {
  const score = by.feed ? 95 : 80;
  return emptyResult(url, by.feed ? "confirmed" : "probable", null, { method: "api", finalUrl: i.url ?? url, adapterId: `source:${by.id}`.slice(0, 60), adapterVersion: "1", amountCents: i.cents, currency: i.currency, originalCents: i.originalCents, stock: i.stock,
    product: { ...emptyIdentity(), name: i.title, brand: i.brand, mpn: i.mpn, sku: i.id, gtins: i.gtin ? [i.gtin] : [], imageUrl: i.imageUrl }, discountPct: i.originalCents ? Math.round((1 - i.cents / i.originalCents) * 1000) / 10 : null,
    confidence: { score, signals: [{ source: "api", points: score }], agreement: 0, penalties: [] }, candidates: [{ amountCents: i.cents, currency: i.currency, kind: "current", source: "api", evidence: by.name.slice(0, 100) }], notes: [`from ${by.name}`.slice(0, 200)] });
}
