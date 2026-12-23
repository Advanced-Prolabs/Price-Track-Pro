import type { Currency, ExtractionResult, VariantOption } from "./types";
import { emptyResult } from "./extract";
import { emptyIdentity, normaliseGtin } from "./identity";
import { normaliseCurrency } from "./money";

/** Shop systems that offer each public product as plain data, at an address made from the page's own. */
export interface PublicData { platform: "shopify" | "woocommerce"; currency: Currency | null }

/** Recognises such a shop from a page we have already read. */
export function detectPublicData(html: string): PublicData | null {
  if (/cdn\.shopify\.com|Shopify\.(shop|theme)\b/.test(html) && /Shopify\.currency|"shopify-|shopify-digital-wallet|Shopify\.shop\b/.test(html)) return { platform: "shopify", currency: normaliseCurrency(/Shopify\.currency\s*=\s*\{\s*"active"\s*:\s*"([A-Z]{3})"/.exec(html)?.[1]) };
  if (/wp-content\/plugins\/woocommerce|woocommerce-product-gallery|class="[^"]*\bwoocommerce-page\b/.test(html)) return { platform: "woocommerce", currency: null };
  return null;
}
export function publicDataUrl(page: string, p: PublicData["platform"]): string | null {
  const u = new URL(page), parts = u.pathname.split("/").filter(Boolean);
  if (p === "shopify") { const i = parts.lastIndexOf("products"), handle = i >= 0 ? parts[i + 1] : undefined; return handle ? `${u.origin}/products/${handle}.js` : null; }
  const slug = parts.at(-1); return slug && /^[a-z0-9%_-]+$/i.test(slug) && parts.length > 1 ? `${u.origin}/wp-json/wc/store/v1/products?slug=${slug}` : null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v), str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const whole = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

/** Reads that product data. The price is the store's own, so one source is enough, but only with a known currency. */
export function readPublicData(body: unknown, o: { url: string; dataUrl: string; platform: PublicData["platform"]; currency: Currency | null; variantKey?: string | null }): ExtractionResult {
  const fail = (reason: "no_price" | "not_found" | "variant_required" | "variant_not_found", more: Partial<ExtractionResult> = {}) => emptyResult(o.url, "extraction_failed", reason, { method: "static", finalUrl: o.dataUrl, ...more });
  let name: string | null, cents: number | null, was: number | null, stock: ExtractionResult["stock"], currency = o.currency, variants: VariantOption[] = [], product = emptyIdentity(), variantKey: string | null = null;
  if (o.platform === "shopify") {
    const p = obj(body) && obj(body.product) ? body.product : body; if (!obj(p) || !Array.isArray(p.variants)) return fail("no_price");
    const vs = p.variants.filter(obj), want = o.variantKey || new URL(o.url).searchParams.get("variant");
    variants = vs.length > 1 ? vs.map((v) => ({ key: str(v.id) ?? "", label: str(v.public_title ?? v.title) ?? "", amountCents: whole(v.price), stock: v.available === true ? "in_stock" as const : v.available === false ? "out_of_stock" as const : "unknown" as const })).filter((v) => v.key) : [];
    const v = want ? vs.find((x) => str(x.id) === want) : new Set(vs.map((x) => x.price)).size === 1 ? vs[0] : undefined;
    name = str(p.title); product = { ...product, name, brand: str(p.vendor), sku: str(v?.sku ?? vs[0]?.sku), gtins: [normaliseGtin(v?.barcode)].filter((g): g is string => !!g), imageUrl: str(p.featured_image)?.replace(/^\/\//, "https://") ?? null };
    if (!v) return fail(want ? "variant_not_found" : "variant_required", { product, variants });
    cents = whole(v.price); was = whole(v.compare_at_price); stock = v.available === true || (!want && p.available === true) ? "in_stock" : v.available === false ? "out_of_stock" : "unknown"; variantKey = want ? str(v.id) : null;
  } else {
    const p = Array.isArray(body) ? body[0] : body; if (!obj(p)) return fail("not_found");
    const pr = p.prices; if (!obj(pr)) return fail("no_price");
    // Written in the smallest unit, with the number of decimals beside it.
    const minor = (v: unknown) => { const n = Number(str(v)), d = Number(pr.currency_minor_unit ?? 2); return Number.isSafeInteger(n) && n > 0 && d >= 0 && d <= 4 ? Math.round((n * 100) / 10 ** d) : null; };
    name = str(p.name)?.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&") ?? null; product = { ...product, name, sku: str(p.sku), imageUrl: Array.isArray(p.images) && obj(p.images[0]) ? str(p.images[0].src) : null };
    if (obj(pr.price_range) || p.has_options === true || p.type === "variable") return fail("variant_required", { product });
    cents = minor(pr.price); was = minor(pr.regular_price); currency = normaliseCurrency(pr.currency_code) ?? currency; stock = p.is_in_stock === true ? "in_stock" : p.is_in_stock === false ? "out_of_stock" : "unknown";
  }
  if (!cents) return fail("no_price", { product, variants });
  const originalCents = was && was > cents ? was : null;
  return emptyResult(o.url, currency ? "confirmed" : "unverified", null, {
    method: "static", finalUrl: o.dataUrl, adapterId: o.platform, adapterVersion: "1", product, variants, variantKey, amountCents: cents, currency, originalCents, discountPct: originalCents ? Math.round((1 - cents / originalCents) * 1000) / 10 : null, stock,
    confidence: { score: currency ? 90 : 60, signals: [{ source: "api", points: 90 }], agreement: 0, penalties: currency ? [] : [{ reason: "currency not stated", points: 30 }] },
    candidates: [{ amountCents: cents, currency, kind: "current", source: "api", evidence: `${o.platform} public product data` }], notes: ["read from the store's public product data"],
  });
}
