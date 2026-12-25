import { normaliseBrand, normaliseModel } from "./identity";
import { matchHit, modelInAddress, type SearchTarget } from "./research";
import type { ProductIdentity } from "./types";

/** Reads the lists of pages (sitemaps) that stores publish for automated visitors. */
export const sitemapsOf = (robots: string): string[] => [...new Set([...robots.matchAll(/^\s*sitemap:\s*(https:\/\/\S+)/gim)].map((m) => m[1]!))];
const unescape = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#38;/g, "&").trim();
/** `index` is true when the addresses are further lists rather than pages. Addresses of pictures inside an entry are left out. */
export function readSitemap(xml: string): { index: boolean; urls: string[] } {
  return { index: /<sitemapindex[\s>]/i.test(xml.slice(0, 2000)), urls: [...xml.matchAll(/<loc>([^<]{1,2000}|\s*<!\[CDATA\[[^\]]{1,2000}\]\]>\s*)<\/loc>/gi)].map((m) => unescape(m[1]!)).filter((u) => u.startsWith("https://")) };
}
/** The lists worth reading: those named after products, or all that aren't clearly about something else. */
export function productLists(urls: string[]): string[] {
  const other = /image|video|manual|blog|article|news|content|categor|collection|brand|store-?loc|location|keyword/i, last = (u: string) => u.split("?")[0]!.split("/").pop()!;
  const named = urls.filter((u) => /product|pdp|(^|[^a-z])items?([^a-z]|$)/i.test(last(u)) && !/image|video|manual/i.test(last(u))); return named.length ? named : urls.filter((u) => !other.test(last(u)));
}
/** Whether an address could show a model number, so that it is worth keeping. */
export const showsModel = (url: string) => { const last = url.split(/[?#]/)[0]!.split("/").filter(Boolean).pop() ?? ""; return last.length > 6 && /\d/.test(last) && /[a-z]/i.test(last); };
/** A model number that is safe to look for: letters and digits, and long enough not to turn up by chance. */
export const searchableModel = (model: string | null): string | null => { const m = model ? normaliseModel(model) : null; return m && m.length >= 5 && /[A-Z]/.test(m) && (m.match(/\d/g)?.length ?? 0) >= 2 ? m : null; };
export { modelInAddress };

/** Whether a page that was opened really is the wanted product. The model must be in its name or address, and nothing may speak against it. */
export function isSameModel(t: SearchTarget, page: { url: string; product: ProductIdentity }): boolean {
  const m = matchHit({ url: page.url, title: page.product.name ?? "", snippet: "", dated: null, meta: {}, offers: [], query: "" }, t); if (!m.ok || !m.exactModel) return false;
  const known = normaliseBrand(t.brand), brand = normaliseBrand(page.product.brand); if (!brand) return true;
  return known ? known === brand || known.includes(brand) || brand.includes(known) : normaliseBrand(`${t.name ?? ""} ${t.url}`.replace(/[-/]+/g, " "))!.replace(/\s/g, "").includes(brand.replace(/\s/g, ""));
}
