import { isObj, isPageProduct, nodeIdentity } from "./embedded";
import { emptyIdentity, normaliseGtin, titleSimilarity } from "./identity";
import type { ProductIdentity } from "./types";
import { cleanText, NOT_PRICE, pathLabel, PRICE_KEY, priceUnit, type DataPlace } from "./visit";

/** Whether an entry in a list is this page's product, by its own details or those of an object inside it. */
const isThis = (v: unknown, product: ProductIdentity | null) => !!product && isObj(v) && [v, ...Object.values(v).filter(isObj)].some((n) => isPageProduct(nodeIdentity(n), product));

/**
 * Reads one address inside JSON. "*" stands for the entry of a list that is this page's product. A position in a list is
 * never used, because the next page may have something else there.
 */
export function valuesAt(body: unknown, path: string, product: ProductIdentity | null): unknown[] {
  let at: unknown[] = [body];
  for (const k of path.split(".")) at = at.flatMap((v) => (k === "*" ? (Array.isArray(v) ? v.slice(0, 500).filter((x) => isThis(x, product)) : []) : isObj(v) && Object.hasOwn(v, k) ? [v[k]] : []));
  return at;
}
interface Leaf { path: string; key: string; value: unknown; /** It sits inside an object that is this page's product. */ mine: boolean }
/** Every single value that has a dependable address, with a limit so that a huge answer can't stall a worker. */
export function* leaves(body: unknown, product: ProductIdentity | null): Generator<Leaf> {
  const stack: { v: unknown; path: string; depth: number; mine: boolean }[] = [{ v: body, path: "", depth: 0, mine: false }]; let seen = 0;
  while (stack.length && seen++ < 20_000) {
    const { v, path, depth, mine } = stack.pop()!; if (depth > 11) continue;
    if (Array.isArray(v)) { const hit = v.slice(0, 500).find((x) => isThis(x, product)); if (hit) stack.push({ v: hit, path: path ? `${path}.*` : "*", depth: depth + 1, mine: true }); continue; }
    if (!isObj(v)) continue;
    const here = mine || isThis(v, product);
    for (const [k, x] of Object.entries(v)) {
      if (!/^[\w$-]+$/.test(k)) continue; const p = path ? `${path}.${k}` : k;
      if (typeof x === "object") stack.push({ v: x, path: p, depth: depth + 1, mine: here }); else yield { path: p, key: k, value: x, mine: here };
    }
  }
}
export function pathsTo(body: unknown, cents: number, product: ProductIdentity | null): { path: string; unit: "dollars" | "cents" }[] {
  const out: { path: string; unit: "dollars" | "cents" }[] = [];
  for (const l of leaves(body, product)) { const unit = PRICE_KEY.test(l.key) && !NOT_PRICE.test(l.path) ? priceUnit(l.value, cents) : null; if (unit) out.push({ path: l.path, unit }); if (out.length === 3) break; }
  return out;
}

const PLAIN_PRICE = /^(price|currentPrice|sellPrice|sellingPrice|finalPrice|nowPrice|salePrice|offerPrice|displayPrice|now)$/i;
/**
 * Finds which of the page's data answers hold this product, and where. `cents` is the price that was confirmed, or null.
 * Without a confirmed price, an amount is only reported as something to look at.
 */
export function findProductData(answers: { url: string; body: unknown }[], product: ProductIdentity, cents: number | null): DataPlace[] {
  const out: DataPlace[] = [];
  for (const a of answers) {
    const source = pathLabel(new URL(a.url).pathname), here: DataPlace[] = [], put = (l: Leaf, field: DataPlace["field"], agrees: boolean) => { if (here.filter((d) => d.field === field).length < 2) here.push({ source, field, path: l.path, value: cleanText(String(l.value), 80), agrees, usable: field === "price" && agrees && /^[\w$.\-/*]{1,80}$/.test(source) }); };
    let about = false;
    for (const l of leaves(a.body, product)) {
      about ||= l.mine;
      if (/gtin|ean|barcode|upc/i.test(l.key) && product.gtins.includes(normaliseGtin(l.value) ?? "")) put(l, "gtin", true);
      else if (/sku|code|id$/i.test(l.key) && product.sku && String(l.value).toLowerCase() === product.sku.toLowerCase()) put(l, "sku", true);
      else if (/name|title/i.test(l.key) && typeof l.value === "string" && titleSimilarity({ ...emptyIdentity(), name: l.value }, product) >= 0.8) put(l, "name", true);
      else if (/stock|availab/i.test(l.key) && l.mine && ["string", "boolean", "number"].includes(typeof l.value)) put(l, "stock", false);
      else if (cents !== null ? PRICE_KEY.test(l.key) && !NOT_PRICE.test(l.path) && priceUnit(l.value, cents) : l.mine && PLAIN_PRICE.test(l.key) && !NOT_PRICE.test(l.path) && /\d/.test(String(l.value))) put(l, "price", cents !== null);
    }
    // An equal amount in an answer about something else proves nothing.
    if (about || here.some((d) => d.field !== "price" && d.field !== "stock")) out.push(...here); if (out.length >= 40) break;
  }
  const rank = ["price", "gtin", "sku", "name", "stock"]; return out.sort((x, y) => rank.indexOf(x.field) - rank.indexOf(y.field)).slice(0, 40);
}

// Finding a price without opening the store: search results, and the page lists that other stores publish.
export * from "./research";
export * from "./catalogue";
