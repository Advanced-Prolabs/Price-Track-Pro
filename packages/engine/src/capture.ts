import * as cheerio from "cheerio";
import type { RetailerAdapter } from "./adapters";
import { adapterFor } from "./adapters";
import { findProductData, valuesAt } from "./data";
import { embeddedJson, isObj } from "./embedded";
import { extractFromPage } from "./extract";
import type { FeedItem, FeedMapping } from "./feeds";
import { normaliseGtin } from "./identity";
import { parsePriceValue } from "./money";
import { parseStock } from "./structured";
import type { Currency, ExtractionResult, PageSnapshot, ProductIdentity, RenderedPrice } from "./types";
import { cleanPath, sameSite } from "./visit";

/**
 * One product page that a customer chose to send from their own browser. Everything here removes what isn't about the
 * product. The extension runs it before anything leaves the browser, and the website runs it again on what arrives.
 */
export interface CapturedRequest {
  url: string; method: "GET" | "POST"; status: number;
  /** The page signed this request with a sign-in header. Only that fact is kept, never the header. */
  signedIn: boolean;
  /** Parameters whose values were removed. A request with one of these can't be repeated from what we keep. */
  removed: string[];
  body: unknown;
}
export interface CapturedPage { url: string; html: string; rendered: RenderedPrice[]; network: CapturedRequest[] }

export const CAPTURE_LIMITS = { html: 1_500_000, network: 1_500_000, body: 400_000, requests: 40, rendered: 60 };

// Words that name a person, an account or a way in. A key is split into words, so "productCard" and "discount" stay.
const PRIVATE_WORDS = new Set("password passwd passcode pwd token tokens secret session sessions cookie cookies auth authorization authentication jwt csrf xsrf nonce credential credentials signature email emails phone mobile telephone address addresses postcode birthday dob firstname lastname surname fullname username user users customer customers shopper visitor account accounts profile cart carts basket baskets checkout payment payments wishlist wishlists iban bsb cvv cvc ip geolocation latitude longitude".split(" "));
const PRIVATE_NAME = /creditcard|cardnumber|cardholder|firstname|lastname|loyaltynumber|membernumber|memberid|userid|customerid|sessionid|accesstoken|apikey|deliveryaddress|billing|dateofbirth/;
const words = (k: string) => k.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter(Boolean);
export const isPrivateKey = (k: string) => words(k).some((w) => PRIVATE_WORDS.has(w)) || PRIVATE_NAME.test(k.toLowerCase().replace(/[^a-z]/g, ""));

const luhn = (d: string) => [...d].reverse().reduce((s, c, i) => { const n = Number(c) * (i % 2 ? 2 : 1); return s + (n > 9 ? n - 9 : n); }, 0) % 10 === 0;
const isCode = (s: string) => s.length >= 32 && /\d/.test(s) && /[a-z]/i.test(s) && !/^[a-z]+(-[a-z\d]+)+$/i.test(s);
/** Text without addresses, phone numbers, card numbers or access codes. Barcodes and model numbers stay. */
export function cleanValue(s: string): string {
  if (/^https?:\/\/\S+$/i.test(s)) { try { const u = new URL(s); return `${u.protocol}//${u.host}${cleanPath(u.pathname)}`; } catch { return ""; } }
  return s.replace(/\bhttps?:\/\/[^\s"'<>)\\]+/gi, (m) => cleanValue(m))
    .replace(/[^\s@"'<>=:;,()]+@[^\s@"'<>,;()]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\beyJ[\w-]{8,}(\.[\w-]+){0,2}/g, "[code]")
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, "[code]")
    .replace(/(?<![\d.\w])(?:\+61[ -]?|0)[2-478](?:[ -]?\d){8}(?![\d\w])/g, "[phone]")
    .replace(/(?<![\d.\w])\d(?:[ -]?\d){14,18}(?![\d\w])/g, (m) => (luhn(m.replace(/\D/g, "")) ? "[number]" : m))
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, (m) => (isCode(m) ? "[code]" : m));
}
// A store's own number can look like a phone number, such as 0284074100. Where a field says that it names a product, plain digits stay.
const PRODUCT_NUMBER = /^(sku|gtin|ean|upc|mpn|barcode|(product|item|article|variant|sku|model|style)(id|code|number|no|sku))\d{0,2}$/;
const isProductNumber = (k: string, v: unknown) => typeof v === "string" && /^\d{4,14}$/.test(v) && PRODUCT_NUMBER.test(k.replace(/^data-/, "").toLowerCase().replace(/[^a-z\d]/g, ""));
/** The same for data. A private field is left out with everything in it. */
export function cleanJson(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return cleanValue(v.slice(0, 20_000));
  if (typeof v !== "object" || v === null) return v;
  if (depth > 30) return null;
  if (Array.isArray(v)) return v.slice(0, 2000).map((x) => cleanJson(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) if (k !== "__proto__" && k.length <= 200 && !isPrivateKey(k) && !isCode(k) && !/.@./.test(k)) out[k] = isProductNumber(k, x) ? x : cleanJson(x, depth + 1);
  return out;
}

// Parts of a page that greet a person or hold their things. "add-to-cart" is a button of the product, so it stays.
const PERSONAL_PARTS = "[class*='minicart' i],[class*='mini-cart' i],[id*='minicart' i],[id*='mini-cart' i],[class*='cart-drawer' i],[id*='cart-drawer' i],[class*='my-account' i],[id*='my-account' i],[class*='account-menu' i],[class*='customer-name' i],[class*='user-name' i],[class*='greeting' i],[class*='signed-in' i],[class*='recently-viewed' i],[class*='wishlist-items' i]";
const KEEP_ATTR = /^(id|class|itemprop|itemtype|itemscope|content|property|name|type|value|lang|role|alt|title|href|src|selected|disabled|hidden|datetime|aria-(label|hidden|checked|disabled|current|selected)|data-[\w-]+)$/;
/** The page as text and published data. Program code, forms' contents, site menus and account parts are removed. */
export function cleanHtml(html: string): string {
  const $ = cheerio.load(html), data = embeddedJson($), ld = $('script[type*="ld+json"]').toArray().map((e) => $(e).text());
  $("script,style,svg,noscript,link,iframe,object,embed,template,textarea,canvas,video,audio,source,dialog").remove();
  $(PERSONAL_PARTS).not("html,body,main").remove();
  $("header,footer,nav").each((_, n) => { const el = $(n); if (!el.find("h1").length && !el.closest("main,article").length) el.remove(); });
  // A store's buttons say whether it sells the product. What somebody typed does not matter.
  $("input").not('[type="submit"],[type="button"],[type="radio"]').remove();
  $("meta").each((_, n) => { const k = `${$(n).attr("name") ?? ""}${$(n).attr("property") ?? ""}${$(n).attr("itemprop") ?? ""}`; if (!k || isPrivateKey(k)) $(n).remove(); });
  $("*").contents().each((_, n) => {
    if (n.type === "comment") { $(n).remove(); return; }
    if (n.type === "text") { if (!isProductNumber($(n).parent().attr("itemprop") ?? "", n.data.trim())) n.data = cleanValue(n.data); return; }
    if (n.type !== "tag") return;
    for (const [a, v] of Object.entries(n.attribs)) {
      if (a === "style" && /display:\s*none/i.test(v)) n.attribs[a] = "display:none";
      else if (!KEEP_ATTR.test(a) || a !== "name" && a.startsWith("data-") && isPrivateKey(a) || v.length > 2000 || /^(data|javascript):/i.test(v)) delete n.attribs[a];
      else if (a === "href" || a === "src") n.attribs[a] = v.startsWith("http") ? cleanValue(v) : v.replace(/[?#].*$/, "");
      else if (!isProductNumber(a === "content" ? n.attribs.itemprop ?? n.attribs.property ?? "" : a, v)) n.attribs[a] = cleanValue(v);
    }
  });
  const put = (type: string, id: string | null, body: unknown) => { const s = JSON.stringify(body).replace(/</g, "\\u003c"); if (s.length <= CAPTURE_LIMITS.body * 2) $("head").append(`<script type="${type}"${id ? ` id="${id.replace(/[^\w$.\-/]/g, "")}"` : ""}>${s}</script>`); };
  for (const t of ld) try { put("application/ld+json", null, cleanJson(JSON.parse(t))); } catch { /* not readable, so of no use */ }
  for (const d of data) put("application/json", d.label, cleanJson(d.body));
  return $.html().replace(/[ \t]{3,}/g, " ").replace(/(\s*\n){3,}/g, "\n\n");
}

/** Requests that belong to a person, to buying or to advertising are never kept, whatever they answer. */
export const NOT_PRODUCT = /(^|[/._-])(log-?in|sign-?in|sign-?up|sign-?out|logout|register|auth|oauth2?|sso|identity|token|session|account|customer|user|users|me|profile|member|loyalty|cart|basket|bag|checkout|payment|payments|pay|order|orders|address|addresses|wishlist|track|tracking|collect|beacon|analytics|telemetry|pixel|events?|consent|chat|graphql-auth)([/._-]|$)/i;
export const isProductRequest = (url: string, page: string, method = "GET") => {
  let u: URL; try { u = new URL(url); } catch { return false; }
  // Reading data by POST is usual for GraphQL and search. Any other POST changes something, so it isn't looked at.
  return u.protocol === "https:" && !NOT_PRODUCT.test(u.pathname) && (method === "GET" || method === "POST" && /graphql|search|query|product|price/i.test(u.pathname)) && (sameSite(url, page) || /product|price|catalog|search|offer|stock|graphql|variant/i.test(u.hostname + u.pathname));
};
/** An address without personal parts. A value stays only when the product page's own address or product data has it too. */
export function cleanAddress(raw: string, known: ReadonlySet<string>): { url: string; removed: string[] } {
  const u = new URL(raw), out = new URL(`${u.protocol}//${u.host}${cleanPath(u.pathname)}`), removed: string[] = [];
  for (const [k, v] of u.searchParams) {
    if (!/^[\w.\-[\]:]{1,40}$/.test(k) || isCode(k)) continue;
    if (!isPrivateKey(k) && (known.has(v.toLowerCase()) || /^(true|false|en|au|en-au|aud|json|\d{1,2})$/i.test(v))) out.searchParams.append(k, v); else if (!removed.includes(k)) removed.push(k);
  }
  return { url: out.href, removed: removed.slice(0, 20) };
}
/** Short values that name this product: parts of its address and its published numbers. */
export function productValues(pageUrl: string, id?: ProductIdentity | null): Set<string> {
  const u = new URL(pageUrl), all = [...u.pathname.split("/").map((s) => { try { return decodeURIComponent(s); } catch { return s; } }), u.pathname.split("/").pop()!.replace(/\.\w+$/, ""), ...u.searchParams.values(), id?.sku, id?.mpn, id?.model, ...(id?.gtins ?? []).flatMap((g) => [g, g.replace(/^0+/, "")])];
  return new Set(all.filter((x): x is string => !!x && x.length >= 3 && x.length <= 120 && !isCode(x) && !x.includes("@")).map((x) => x.toLowerCase()));
}

export interface RawRequest { url: string; method?: string; status?: number; signedIn?: boolean; removed?: unknown; body: unknown }
/** Cleans a page. It accepts anything and returns only what fits, or null when there is no page in it. */
export function cleanCapture(raw: unknown): CapturedPage | null {
  const p = raw as { url?: unknown; html?: unknown; rendered?: unknown; network?: unknown } | null;
  if (!p || typeof p.url !== "string" || typeof p.html !== "string" || p.html.length > 12_000_000) return null;
  let page: URL; try { page = new URL(p.url); } catch { return null; } if (page.protocol !== "https:") return null;
  const html = cleanHtml(p.html); if (html.length > CAPTURE_LIMITS.html) return null;
  const list = Array.isArray(p.rendered) ? (p.rendered as RenderedPrice[]) : [], num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10) / 10 : 0);
  const rendered = list.slice(0, CAPTURE_LIMITS.rendered).filter((r) => typeof r?.text === "string" && typeof r.context === "string").map((r) => ({ text: cleanValue(r.text.slice(0, 60)), context: cleanValue(r.context.slice(0, 220)), fontSize: num(r.fontSize), top: num(r.top), struck: r.struck === true, nearHeading: r.nearHeading === true }));
  const known = productValues(p.url, extractFromPage(snapshot({ url: p.url, html, rendered: [], network: [] })).product), network: CapturedRequest[] = []; let size = 0;
  for (const r of Array.isArray(p.network) ? (p.network as RawRequest[]).slice(0, 200) : []) {
    const method = r?.method === "POST" ? "POST" : "GET"; if (typeof r?.url !== "string" || typeof r.body !== "object" || r.body === null || !isProductRequest(r.url, p.url, method)) continue;
    const body = cleanJson(r.body), n = JSON.stringify(body).length; if (n > CAPTURE_LIMITS.body || size + n > CAPTURE_LIMITS.network || network.length >= CAPTURE_LIMITS.requests) continue;
    const a = cleanAddress(r.url, known), before = Array.isArray(r.removed) ? r.removed.filter((k): k is string => typeof k === "string" && /^[\w.\-[\]:]{1,40}$/.test(k)) : [];
    size += n; network.push({ url: a.url, method, status: typeof r.status === "number" ? r.status : 200, signedIn: r.signedIn === true, removed: [...new Set([...a.removed, ...before])].slice(0, 20), body });
  }
  // The page's own address can hold a personal part as well.
  const own = new URL(p.url); own.hash = ""; for (const [k, v] of [...own.searchParams]) if (isPrivateKey(k) || isCode(v) || v.includes("@")) own.searchParams.delete(k);
  return { url: own.href, html, rendered, network };
}

/** Reads a captured page with the same code as every other page. */
export const snapshot = (p: CapturedPage): PageSnapshot => ({ url: p.url, finalUrl: p.url, status: 200, headers: {}, html: p.html, networkJson: p.network.map((n) => ({ url: n.url, body: n.body })), rendered: p.rendered, method: "browser" });
export const readCapture = (p: CapturedPage, o: { adapter?: RetailerAdapter; variantKey?: string | null } = {}): ExtractionResult => extractFromPage(snapshot(p), { adapter: o.adapter ?? adapterFor(p.url), variantKey: o.variantKey });
/** The customer said that this is the price on their screen. That is a second, independent sight of it. */
export const agreed = (r: ExtractionResult, cents: number | null): ExtractionResult => (cents === null || r.amountCents !== cents || !r.currency || !["probable", "unverified"].includes(r.status) ? r : { ...r, status: "confirmed", reason: null, notes: [...r.notes, "the customer confirmed the price on their screen"] });

// What a store's pages ask for ---------------------------------------------------------------------------------------------
export interface EndpointField { field: "price" | "sku" | "gtin" | "name" | "stock"; path: string; unit: "dollars" | "cents" | null; agrees: boolean }
export interface Endpoint { host: string; path: string; keys: string[]; template: string | null; own: boolean; schema: Record<string, string>; schemaHash: string; fields: EndpointField[]; signedIn: boolean; sessionKeys: boolean }

/** The names and kinds of an answer's fields, never their values. */
export function schemaOf(body: unknown): Record<string, string> {
  const out: Record<string, string> = {}, stack: [unknown, string, number][] = [[body, "", 0]]; let n = 0;
  while (stack.length && n < 250) {
    const [v, path, depth] = stack.shift()!; if (depth > 8) continue;
    if (Array.isArray(v)) { out[path || "."] = "list"; if (v.length) stack.push([v[0], path ? `${path}.*` : "*", depth + 1]); n++; continue; }
    if (!isObj(v)) { out[path] ??= v === null ? "empty" : typeof v; n++; continue; }
    // A key that is a number or a code names one thing, such as a product, and not a kind of field.
    for (const [k, x] of Object.entries(v).slice(0, 80)) { const name = /^[A-Za-z_$][\w$-]{0,59}$/.test(k) && !/\d{4}/.test(k) ? k : "#"; stack.push([x, path ? `${path}.${name}` : name, depth + 1]); }
  }
  return out;
}
const SESSION_KEY = /sess|token|sid$|^auth|nonce|signature|^sig$|expires|jwt|visitor|user|customer|cart/i;
const hash = (s: string) => { let a = 0x811c9dc5, b = 0x1000193; for (let i = 0; i < s.length; i++) { a = Math.imul(a ^ s.charCodeAt(i), 0x01000193); b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995); } return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0"); };

/** Replaces the parts of an address that name this product, so that it fits every product. Null when nothing in it does. */
export function templateOf(url: string, id: ProductIdentity, pageUrl: string): { template: string | null; path: string } {
  const u = new URL(url), slug = slugOf(pageUrl).toLowerCase(), gtins = id.gtins.flatMap((g) => [g, g.replace(/^0+/, "")]); let hits = 0;
  const swap = (s: string) => { const l = s.toLowerCase(), ext = /\.(js|json)$/.exec(l)?.[0] ?? "", bare = ext ? l.slice(0, -ext.length) : l, name = id.sku && bare === id.sku.toLowerCase() ? "sku" : gtins.includes(bare) ? "gtin" : slug.length >= 4 && bare === slug ? "slug" : null; if (!name) return null; hits++; return `{${name}}${ext}`; };
  const parts = u.pathname.split("/").map((s) => { let d = s; try { d = decodeURIComponent(s); } catch { /* as it is */ } return { fixed: swap(d), raw: s }; });
  const query = [...u.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${swap(v) ?? encodeURIComponent(v)}`), path = parts.map((p) => p.fixed ?? p.raw).join("/");
  return { template: hits && !path.includes("*") ? `https://${u.host}${path}${query.length ? `?${query.join("&")}` : ""}` : null, path: parts.map((p) => p.fixed ?? (/\d{4}/.test(p.raw) || p.raw.length > 40 ? "*" : p.raw)).join("/").slice(0, 300) };
}
/** Which of the page's requests hold this product, and where. A price counts only when it equals the price of the page. */
export function analyseRequests(p: CapturedPage, r: ExtractionResult): Endpoint[] {
  const out = new Map<string, Endpoint>(), cents = r.status === "confirmed" ? r.amountCents : null;
  for (const n of p.network) {
    if (n.method !== "GET" || n.status >= 300) continue;
    const found = findProductData([{ url: n.url, body: n.body }], r.product, cents); if (!found.length) continue;
    const u = new URL(n.url), t = templateOf(n.url, r.product, p.url), key = `${u.host}${t.path}`; if (out.has(key)) continue;
    const fields = found.map((f): EndpointField => { const v = f.field === "price" ? valuesAt(n.body, f.path, r.product)[0] : null; return { field: f.field, path: f.path, agrees: f.agrees, unit: f.field !== "price" ? null : typeof v === "number" && v === cents ? "cents" : "dollars" }; }).filter((f) => f.field !== "price" || f.agrees);
    if (!fields.length) continue;
    const schema = schemaOf(n.body), keys = [...new Set([...u.searchParams.keys(), ...n.removed])].slice(0, 20);
    out.set(key, { host: u.host, path: t.path, keys, template: n.removed.length ? null : t.template, own: sameSite(n.url, p.url), schema, schemaHash: hash(Object.entries(schema).map((e) => e.join(":")).sort().join("|")), fields, signedIn: n.signedIn, sessionKeys: keys.some((k) => SESSION_KEY.test(k)) });
  }
  return [...out.values()].sort((a, b) => Number(b.fields.some((f) => f.field === "price")) - Number(a.fields.some((f) => f.field === "price"))).slice(0, 15);
}
/** Whether an answer still has its price where it used to be. Null when this page didn't ask for it or it is about something else. */
export function stillReads(p: CapturedPage, known: { host: string; path: string; fields: EndpointField[] }, r: ExtractionResult): boolean | null {
  const n = p.network.find((x) => x.method === "GET" && x.status < 300 && new URL(x.url).host === known.host && templateOf(x.url, r.product, p.url).path === known.path), price = known.fields.filter((f) => f.field === "price");
  return !n || !price.length ? null : price.some((f) => valuesAt(n.body, f.path, r.product).length > 0);
}

/** The last part of a page's address, which many stores use as the product's own name. */
export const slugOf = (url: string) => new URL(url).pathname.split("/").filter(Boolean).pop()?.replace(/\.\w+$/, "") ?? "";
/**
 * Reads the answer of an approved request. It was asked for by this product's own number or address, so it is about this
 * product unless it says otherwise. Two different prices are no price.
 */
export function readEndpoint(body: unknown, m: FeedMapping, id: ProductIdentity, currency: Currency | null): FeedItem | null {
  const at = (path: string | undefined) => (path ? valuesAt(body, path, id).filter((v) => ["string", "number", "boolean"].includes(typeof v)) : []), text = (path?: string) => { const v = at(path)[0]; return v === undefined ? null : String(v); };
  const cents = (path?: string) => { const all = new Set(at(path).map((v) => (m.unit === "cents" ? (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null) : parsePriceValue(v)))); return all.size === 1 ? [...all][0]! : null; };
  const price = cents(m.price), sku = text(m.id), gtin = normaliseGtin(text(m.gtin)); if (!price || !currency) return null;
  if (sku && id.sku && sku.toLowerCase() !== id.sku.toLowerCase() || gtin && id.gtins.length && !id.gtins.includes(gtin)) return null;
  const stock = at(m.availability)[0];
  return { url: null, id: sku, gtin, mpn: null, title: text(m.title), brand: null, imageUrl: null, cents: price, currency, originalCents: null, stock: stock === true ? "in_stock" : stock === false ? "out_of_stock" : parseStock(typeof stock === "string" ? stock : null) };
}
