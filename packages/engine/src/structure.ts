import * as cheerio from "cheerio";
import { prepareDom, readDom } from "./dom";
import { embeddedJson } from "./embedded";
import type { PageSnapshot } from "./types";

/** The shape of a page without its content: which data it publishes and what its price area is built from. */
export interface PageStructure { fingerprint: string; features: string[] }

/** Build tools add random parts to names. Only names a person would have chosen are kept. */
export function stableName(n: string): boolean {
  return /^[A-Za-z][\w-]{1,48}$/.test(n) && !/\d{3,}|^(css|sc|jsx|jss|ng-tns|ng-star|ng-c|svelte|emotion|chakra|mui)-?|__[A-Za-z0-9_-]*[A-Z0-9][A-Za-z0-9_-]{3,}$/.test(n)
    && !(/[a-z][A-Z][a-z]?[A-Z0-9]|\d[A-Za-z]\d/.test(n) && n.length < 12);
}
const hash = (s: string) => { let a = 0x811c9dc5, b = 0x1000193; for (let i = 0; i < s.length; i++) { a = Math.imul(a ^ s.charCodeAt(i), 0x01000193); b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995); } return ((a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")); };

export function pageStructure(page: Pick<PageSnapshot, "html">): PageStructure {
  const $ = cheerio.load(page.html), f = new Set<string>();
  $('script[type*="ld+json"]').each((_, el) => { for (const m of $(el).text().matchAll(/"@type"\s*:\s*"([A-Za-z]{3,30})"/g)) if (/Product|Offer|Rating|Breadcrumb/.test(m[1]!)) f.add(`data:${m[1]}`); });
  if ($('[itemtype*="schema.org/Product"]').length) f.add("data:microdata");
  for (const p of ["product:price:amount", "og:price:amount", "product:sale_price:amount"]) if ($(`meta[property="${p}"]`).length) f.add(`meta:${p}`);
  for (const b of embeddedJson($).slice(0, 15)) if (stableName(b.label.replace(/[.$]/g, "_"))) f.add(`script:${b.label}`);
  const custom = new Set<string>();
  $("main *, body > *, [id=app] *").each((_, el) => { const t = el.type === "tag" ? el.tagName : ""; if (t.includes("-") && custom.size < 200) custom.add(t); });
  for (const c of [...custom].filter((c) => /product|price|buy|cart/.test(c)).sort().slice(0, 15)) f.add(`part:${c}`);
  const name = (el: cheerio.Cheerio<never>, tag: string) => { const cls = (el.attr("class") ?? "").split(/\s+/).find(stableName); return cls ? `${tag}.${cls}` : tag; };
  const h1 = $("h1").first(); if (h1.length) f.add(`heading:${name(h1 as never, "h1")}`);
  prepareDom($);
  const dom = readDom($);
  for (const c of dom.candidates.filter((c) => ["current", "sale", "unknown"].includes(c.kind)).slice(0, 4)) { const at = c.evidence.split(' "')[0]!, [tag, cls] = at.split("."); f.add(`price:${cls && stableName(cls) ? at : tag}`); }
  if (dom.hasBuyButton) f.add("buy-button");
  const features = [...f].sort().slice(0, 40);
  return { fingerprint: hash(features.join("|")), features };
}

/** 1 means the same shape, 0 means nothing in common. */
export function structureSimilarity(a: string[], b: string[]): number {
  if (!a.length && !b.length) return 1;
  const B = new Set(b), both = a.filter((x) => B.has(x)).length;
  return both / (a.length + b.length - both);
}
/** Below this, a page no longer looks like any page this store showed when prices were read well. */
export const SAME_TEMPLATE = 0.5;
export function matchTemplate<T extends { features: string[] }>(s: PageStructure, known: T[]): { best: T | null; similarity: number; changed: boolean } {
  let best: T | null = null, similarity = 0;
  for (const k of known) { const v = structureSimilarity(s.features, k.features); if (v > similarity || !best) { best = k; similarity = v; } }
  return { best, similarity: Math.round(similarity * 100) / 100, changed: known.length > 0 && similarity < SAME_TEMPLATE };
}
