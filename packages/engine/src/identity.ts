import type { ProductIdentity } from "./types";

export const emptyIdentity = (): ProductIdentity => ({
  name: null, brand: null, model: null, mpn: null, sku: null, gtins: [],
  colour: null, size: null, category: null, imageUrl: null,
});

/** Returns the GTIN padded to 14 digits, or null if the check digit is wrong. */
export function normaliseGtin(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const d = String(value).replace(/[\s-]/g, "");
  if (!/^(\d{8}|\d{12,14})$/.test(d) || /^0+$/.test(d)) return null;
  const g = d.padStart(14, "0");
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += Number(g[i]) * (i % 2 === 0 ? 3 : 1);
  return (10 - (sum % 10)) % 10 === Number(g[13]) ? g : null;
}

/** Prefixes 02, 04 and 2x are for use inside one store and say nothing about the product. */
export function isGlobalGtin(gtin14: string): boolean {
  const g13 = gtin14.slice(1);
  return !/^(02|04|2)/.test(g13);
}

export function normaliseModel(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return m.length >= 4 && /\d/.test(m) ? m : null;
}

const BRAND_ALIASES: Record<string, string> = {
  DELONGHI: "DELONGHI", HEWLETTPACKARD: "HP", LGELECTRONICS: "LG", SAMSUNGELECTRONICS: "SAMSUNG",
  FISHERANDPAYKEL: "FISHERPAYKEL", BREVILLEAUSTRALIA: "BREVILLE",
};

export function normaliseBrand(value: string | null | undefined): string | null {
  if (!value) return null;
  const b = value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase()
    .replace(/&/g, "AND").replace(/[^A-Z0-9]/g, "");
  return b ? (BRAND_ALIASES[b] ?? b) : null;
}

const SPEC = /^(\d+(\.\d+)?(GB|TB|MB|L|ML|KG|G|W|KW|V|HZ|MM|CM|M|INCH|IN|K|MP|MAH|PACK|PC|PCS|BAR|STAR|P)|[45]G|USB\d?C?|WIFI\d?E?|HDMI\d?|DDR\d|UHD\d?K?|\d+K|\d+)$/;

/** Finds a manufacturer model number in a title, e.g. "ECAM45086T". Skips sizes and specifications. */
export function modelFromTitle(title: string | null): string | null {
  if (!title) return null;
  const tokens = title.split(/[\s,()|[\]]+/).map((t) => t.replace(/^[^\w]+|[^\w]+$/g, "")).filter(Boolean);
  const good = tokens.filter((t) => {
    const n = t.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return n.length >= 5 && n.length <= 24 && /[A-Z]/.test(n) && (n.match(/\d/g)?.length ?? 0) >= 2 && !SPEC.test(n);
  });
  return good.sort((a, b) => b.length - a.length)[0]?.toUpperCase() ?? null;
}

const COLOURS = ["black", "white", "silver", "grey", "gray", "graphite", "titanium", "gold", "blue", "navy", "red", "green", "pink", "purple", "yellow", "orange", "beige", "cream", "brown", "bronze", "copper", "midnight", "starlight", "charcoal", "stainless"];

export function coloursOf(p: ProductIdentity): string[] {
  const text = `${p.colour ?? ""} ${p.name ?? ""}`.toLowerCase();
  return COLOURS.filter((c) => new RegExp(`\\b${c}\\b`).test(text)).map((c) => (c === "gray" ? "grey" : c));
}

/** Capacities and sizes that make two listings different products, e.g. 256GB against 512GB. */
export function capacitiesOf(p: ProductIdentity): string[] {
  const text = `${p.size ?? ""} ${p.name ?? ""}`.toUpperCase();
  const out = new Set<string>();
  for (const m of text.matchAll(/\b(\d+(?:\.\d+)?)[\s-]?(GB|TB|ML|LITRES?|LITERS?|L|KG|G|W|INCH(?:ES)?|"|MM|CM|PACK)(?![A-Z0-9])/g)) {
    const unit = m[2]!.replace(/^LIT(RE|ER)S?$/, "L").replace(/^(INCH(ES)?|")$/, "IN");
    out.add(`${Number(m[1])}${unit}`);
  }
  return [...out].sort();
}

export function conflicts(a: ProductIdentity, b: ProductIdentity): string[] {
  const out: string[] = [];
  const unitOf = (v: string) => v.replace(/[\d.]/g, "");
  const ca = capacitiesOf(a), cb = capacitiesOf(b);
  for (const unit of new Set(ca.map(unitOf))) {
    const x = ca.filter((v) => unitOf(v) === unit), y = cb.filter((v) => unitOf(v) === unit);
    if (y.length && !x.some((v) => y.includes(v))) out.push(`size:${x.join("/")}≠${y.join("/")}`);
  }
  const oa = coloursOf(a), ob = coloursOf(b);
  if (oa.length && ob.length && !oa.some((c) => ob.includes(c))) out.push(`colour:${oa.join("/")}≠${ob.join("/")}`);
  const cond = (p: ProductIdentity) => /\b(refurbished|renewed|pre-?owned|open box|ex-?demo)\b/i.test(p.name ?? "");
  if (cond(a) !== cond(b)) out.push("condition");
  const bundle = (p: ProductIdentity) => /\b(bundle|package|combo)\b|\+/i.test(p.name ?? "");
  if (bundle(a) !== bundle(b)) out.push("bundle");
  return out;
}

const STOP = new Set(["the", "with", "and", "for", "in", "a", "of", "new", "au", "australian", "stock"]);
function titleTokens(p: ProductIdentity): Set<string> {
  return new Set((p.name ?? "").normalize("NFKD").toLowerCase().replace(/['’]/g, "").split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t)));
}

export function titleSimilarity(a: ProductIdentity, b: ProductIdentity): number {
  const x = titleTokens(a), y = titleTokens(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

export interface MatchResult {
  decision: "same" | "different" | "review";
  confidence: number;
  basis: "gtin" | "brand_model" | "model" | "title" | "none";
  reasons: string[];
}

export function modelsOf(p: ProductIdentity): string[] {
  return [...new Set([p.model, p.mpn, modelFromTitle(p.name)].map(normaliseModel).filter((m): m is string => !!m))];
}

/**
 * Decides whether two listings are the same product. Titles alone never decide "same":
 * a title-only match is sent for a person to confirm.
 */
export function matchProducts(a: ProductIdentity, b: ProductIdentity): MatchResult {
  const clash = conflicts(a, b);
  const ga = a.gtins.filter(isGlobalGtin), gb = b.gtins.filter(isGlobalGtin);
  const sharedGtin = ga.find((g) => gb.includes(g));
  const ma = modelsOf(a), mb = modelsOf(b);
  const sharedModel = ma.find((m) => mb.includes(m));
  const ba = normaliseBrand(a.brand), bb = normaliseBrand(b.brand);
  const brandClash = !!ba && !!bb && ba !== bb;

  if (sharedGtin) {
    // Retailers do publish wrong barcodes, so a clear contradiction goes to review.
    if (clash.length || brandClash) return { decision: "review", confidence: 60, basis: "gtin", reasons: ["same barcode", ...clash, ...(brandClash ? ["brand differs"] : [])] };
    return { decision: "same", confidence: 99, basis: "gtin", reasons: ["same barcode"] };
  }
  if (clash.length) return { decision: "different", confidence: 95, basis: "none", reasons: clash };
  if (brandClash) return { decision: "different", confidence: 95, basis: "none", reasons: ["brand differs"] };
  if (sharedModel) {
    if (ga.length && gb.length) return { decision: "review", confidence: 70, basis: "model", reasons: ["same model", "barcodes differ"] };
    if (ba && bb) return { decision: "same", confidence: 95, basis: "brand_model", reasons: ["same brand and model"] };
    return { decision: "review", confidence: 75, basis: "model", reasons: ["same model", "brand missing on one listing"] };
  }
  if (ma.length && mb.length) return { decision: "different", confidence: 90, basis: "none", reasons: ["model numbers differ"] };
  const sim = titleSimilarity(a, b);
  if (sim >= 0.6) return { decision: "review", confidence: Math.round(sim * 60), basis: "title", reasons: [`titles ${Math.round(sim * 100)}% alike`] };
  return { decision: "different", confidence: 80, basis: "none", reasons: ["no shared identifier"] };
}

export function mergeIdentity(primary: ProductIdentity, extra: Partial<ProductIdentity>): ProductIdentity {
  const out = { ...primary };
  for (const k of ["name", "brand", "model", "mpn", "sku", "colour", "size", "category", "imageUrl"] as const) {
    if (!out[k] && extra[k]) out[k] = extra[k] ?? null;
  }
  out.gtins = [...new Set([...primary.gtins, ...(extra.gtins ?? [])])];
  return out;
}
