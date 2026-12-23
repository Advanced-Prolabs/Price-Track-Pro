import type { CheerioAPI } from "cheerio";
import { emptyIdentity, modelsOf, normaliseGtin, titleSimilarity } from "./identity";
import { normaliseCurrency, parsePriceValue } from "./money";
import type { PriceCandidate, PriceKind, ProductIdentity, SignalSource, VariantOption } from "./types";

type Json = Record<string, unknown>;
export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

const CURRENT = /^(price|currentprice|sellprice|sellingprice|finalprice|nowprice|priceincgst|priceinctax|offerprice|displayprice|unitprice)$/;
const SALE = /^(saleprice|specialprice|promoprice|promotionalprice|discountedprice)$/;
const ORIGINAL = /^(wasprice|was|rrp|listprice|compareatprice|regularprice|originalprice|ticketprice|strikeprice|msrp)$/;
const MEMBER = /^(memberprice|clubprice|loyaltyprice|perksprice)$/;

function keyKind(key: string): PriceKind | null {
  const k = key.toLowerCase().replace(/[^a-z]/g, "");
  if (SALE.test(k)) return "sale";
  if (CURRENT.test(k)) return "current";
  if (ORIGINAL.test(k)) return "original";
  if (MEMBER.test(k)) return "member";
  return null;
}

const MAX_NODES = 60_000;

/** Visits every object without recursion, with a hard limit so a huge payload cannot stall a worker. */
function* objects(root: unknown): Generator<Json> {
  const stack: unknown[] = [root];
  let seen = 0;
  while (stack.length && seen++ < MAX_NODES) {
    const v = stack.pop();
    if (Array.isArray(v)) { for (const x of v) if (typeof x === "object" && x) stack.push(x); }
    else if (isObj(v)) { yield v; for (const x of Object.values(v)) if (typeof x === "object" && x) stack.push(x); }
  }
}

/** Reads a balanced JSON value that starts at `from`. Page scripts are never executed. */
function sliceJson(src: string, from: number): string | null {
  const open = src[from];
  if (open !== "{" && open !== "[") return null;
  let depth = 0, inStr = false;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { if (--depth === 0) return src.slice(from, i + 1); }
  }
  return null;
}

export function embeddedJson($: CheerioAPI): { label: string; body: unknown }[] {
  const out: { label: string; body: unknown }[] = [];
  $("script").each((_, el) => {
    const type = ($(el).attr("type") ?? "").toLowerCase();
    if (type.includes("ld+json")) return;
    const src = $(el).text();
    if (!src || src.length > 4_000_000) return;
    if (type.includes("json")) {
      try { out.push({ label: $(el).attr("id") ?? "application/json", body: JSON.parse(src) }); } catch { /* not JSON */ }
      return;
    }
    for (const m of src.matchAll(/(?:window\.|var |let |const |self\.)?([A-Za-z_$][\w$.]{2,60})\s*=\s*(?=[{[])/g)) {
      if (!/(state|data|product|props|config|item|meta|store|apollo|redux)/i.test(m[1]!)) continue;
      const json = sliceJson(src, m.index + m[0].length);
      if (!json || json.length < 20) continue;
      try { out.push({ label: m[1]!, body: JSON.parse(json) }); } catch { /* a script object, not JSON */ }
      if (out.length > 40) return false;
    }
  });
  return out;
}

export function nodeIdentity(n: Json): ProductIdentity {
  const brand = isObj(n.brand) ? text(n.brand.name) : text(n.brand ?? n.vendor ?? n.manufacturer);
  return {
    ...emptyIdentity(), name: text(n.name ?? n.title ?? n.productName ?? n.displayName), brand,
    model: text(n.model ?? n.modelNumber), mpn: text(n.mpn), sku: text(n.sku ?? n.productCode ?? n.productId),
    gtins: [n.gtin, n.ean, n.barcode, n.upc].map(normaliseGtin).filter((g): g is string => !!g),
  };
}

/** Only a node that is clearly this page's product may contribute, never one from a carousel. */
export function isPageProduct(n: ProductIdentity, page: ProductIdentity): boolean {
  if (n.gtins.some((g) => page.gtins.includes(g))) return true;
  if (n.sku && page.sku && n.sku.toLowerCase() === page.sku.toLowerCase()) return true;
  const a = modelsOf(n), b = modelsOf(page);
  if (a.length && b.length) return a.some((m) => b.includes(m));
  return titleSimilarity(n, page) >= 0.8;
}

function priceOf(v: unknown, shopifyCents: boolean): number | null {
  if (isObj(v)) return priceOf(v.amount ?? v.value ?? v.price ?? v.current, false);
  if (shopifyCents && typeof v === "number" && Number.isInteger(v)) return v > 0 ? v : null;
  return parsePriceValue(v);
}

/** Shopify's own product objects give prices as whole cents: 3995 means $39.95. */
function isShopifyProduct(n: Json, variants: Json[]): boolean {
  const named = "handle" in n || (typeof n.gid === "string" && n.gid.startsWith("gid://shopify/Product/"));
  return named && variants.length > 0 && (typeof n.price === "number" || typeof variants[0]!.price === "number");
}

export interface EmbeddedData { candidates: PriceCandidate[]; variants: VariantOption[]; identity: ProductIdentity | null }

export function readEmbedded(blobs: { label: string; body: unknown }[], page: ProductIdentity, source: SignalSource): EmbeddedData {
  const out: EmbeddedData = { candidates: [], variants: [], identity: null };
  if (!page.name && !page.sku && !page.gtins.length) return out;
  // Variants read together with their Shopify product. Alone they do not show that they are in cents.
  const handled = new WeakSet<Json>();
  for (const blob of blobs) {
    for (const n of objects(blob.body)) {
      if (handled.has(n)) continue;
      const variants = Array.isArray(n.variants) ? n.variants.filter(isObj) : [];
      const shopify = isShopifyProduct(n, variants);
      if (shopify) for (const v of variants) handled.add(v);
      // Shopify's page analytics object ("meta.product") names only the variants, not the product.
      const ids = [nodeIdentity(n), ...(shopify ? variants.map(nodeIdentity) : [])].filter((i) => i.name || i.sku || i.gtins.length);
      const id = ids.find((i) => isPageProduct(i, page));
      if (!id) continue;
      out.identity ??= id;
      const currency = normaliseCurrency(n.currency ?? n.currencyCode ?? n.priceCurrency ?? (isObj(n.price) ? n.price.currency ?? n.price.currencyCode : null));
      const push = (node: Json, key: string | null, path: string) => {
        for (const [k, v] of Object.entries(node)) {
          const kind = keyKind(k);
          if (!kind) continue;
          const cents = priceOf(v, shopify);
          if (cents) out.candidates.push({ amountCents: cents, currency, kind, source, evidence: `${blob.label}:${path}${k}`.slice(0, 120), variantKey: key });
        }
        for (const wrap of ["pricing", "prices", "price"]) {
          const p = node[wrap];
          if (!isObj(p)) continue;
          for (const [k, v] of Object.entries(p)) {
            const kind = k === "now" || k === "current" ? "current" : keyKind(k);
            const cents = kind ? priceOf(v, false) : null;
            if (kind && cents && !(wrap === "price" && kind === "current")) out.candidates.push({ amountCents: cents, currency, kind, source, evidence: `${blob.label}:${path}${wrap}.${k}`.slice(0, 120), variantKey: key });
          }
        }
      };
      if (variants.length > 1) {
        for (const v of variants) {
          const key = text(v.id) ?? text(v.sku);
          if (!key) continue;
          const before = out.candidates.length;
          push(v, key, "variants.");
          const cents = out.candidates.slice(before).find((c) => c.kind === "current" || c.kind === "sale")?.amountCents ?? null;
          if (!out.variants.some((x) => x.key === key))
            out.variants.push({ key, label: text(v.title ?? v.name ?? v.public_title) ?? key, amountCents: cents, stock: v.available === true ? "in_stock" : v.available === false ? "out_of_stock" : "unknown" });
        }
      } else {
        push(n, null, "");
        if (shopify && variants[0]) push(variants[0], null, "variants.");
      }
    }
  }
  // A sale price beside a plain price means the plain one is the usual price.
  if (out.candidates.some((c) => c.kind === "sale")) {
    const sale = Math.min(...out.candidates.filter((c) => c.kind === "sale").map((c) => c.amountCents));
    for (const c of out.candidates) if (c.kind === "current" && c.amountCents > sale) c.kind = "original";
  }
  return out;
}
