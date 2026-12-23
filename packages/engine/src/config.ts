import * as cheerio from "cheerio";
import type { RetailerAdapter } from "./adapters";
import { normaliseCurrency } from "./money";
import type { Currency, PriceKind } from "./types";

export type ConfigKind = Extract<PriceKind, "current" | "sale" | "original" | "member">;
export type Blockable = "image" | "media" | "font";
/**
 * What is known about reading one store, kept as data. It is written by discovery or by an operator, tested, and
 * approved by a person before it counts. It can hold no code, no cookies and no sign-in details.
 */
export interface AdapterConfig {
  /** Addresses of product pages, such as "/products/*". */
  productPaths: string[];
  /** The cheapest way that reads this store reliably. "auto" tries the page source first. */
  method: "auto" | "static" | "browser";
  selectors: { kind: ConfigKind; css: string }[];
  /** Places inside JSON that the page publishes. In a path, "*" is the entry of a list that is this page's product. */
  dataPaths: { kind: ConfigKind; label: string; path: string; unit: "dollars" | "cents" }[];
  /** Used only when the page itself states no currency. */
  currency: Currency | null;
  /** The address parameter that names a variant. */
  variantParam: string | null;
  ready: { selector: string | null; settleMs: number; timeoutMs: number };
  block: Blockable[];
  /** Parts of the page whose prices never belong to the product. */
  ignore: string[];
  /** How the browser is set up here: window size, language, time zone, and whether it runs in a visible window. It always gives our own name. */
  browser: { width: number; height: number; locale: string; timezone: string; visible: boolean };
}
export const DEFAULT_CONFIG: AdapterConfig = {
  productPaths: [], method: "auto", selectors: [], dataPaths: [], currency: null, variantParam: null,
  ready: { selector: null, settleMs: 600, timeoutMs: 12_000 }, block: ["image", "media", "font"], ignore: [],
  browser: { width: 1366, height: 900, locale: "en-AU", timezone: "Australia/Sydney", visible: false },
};

const KINDS = ["current", "sale", "original", "member"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Simple selectors only. Anything that could be slow or hard to review is refused. */
export function safeSelector(css: unknown): css is string {
  if (typeof css !== "string" || !css.trim() || css.length > 200) return false;
  if (!/^[\w\s\-#.[\]="'>*^$/:()@]+$/.test(css) || /:(?!nth-of-type\(\d+\)|first-child|last-child)/.test(css.replace(/"[^"]*"|'[^']*'/g, ""))) return false;
  try { cheerio.load("<p></p>")(css); return true; } catch { return false; }
}

/** Checks a stored or typed configuration. Every problem is listed, and nothing invalid is kept. */
export function parseConfig(raw: unknown): { config: AdapterConfig; problems: string[] } {
  const problems: string[] = [], c = structuredClone(DEFAULT_CONFIG);
  if (!isObj(raw)) return { config: c, problems: ["not an object"] };
  const known = new Set(Object.keys(DEFAULT_CONFIG));
  for (const k of Object.keys(raw)) if (!known.has(k)) problems.push(`${k} is not a setting`);
  const list = (k: string, max: number): unknown[] => { const v = raw[k]; if (v === undefined) return []; if (!Array.isArray(v) || v.length > max) { problems.push(`${k} must be a list of at most ${max}`); return []; } return v; };
  const int = (v: unknown, lo: number, hi: number, d: number, k: string) => { if (v === undefined) return d; if (typeof v !== "number" || !Number.isInteger(v) || v < lo || v > hi) { problems.push(`${k} must be ${lo} to ${hi}`); return d; } return v; };
  for (const p of list("productPaths", 10)) if (typeof p === "string" && /^\/[\w\-./*%+]{0,150}$/.test(p)) c.productPaths.push(p); else problems.push("a product path is not valid");
  if (raw.method !== undefined) { if (["auto", "static", "browser"].includes(raw.method as string)) c.method = raw.method as AdapterConfig["method"]; else problems.push("method is not valid"); }
  for (const s of list("selectors", 12)) if (isObj(s) && KINDS.includes(s.kind as string) && safeSelector(s.css)) c.selectors.push({ kind: s.kind as ConfigKind, css: s.css }); else problems.push("a selector is not valid");
  for (const d of list("dataPaths", 12)) if (isObj(d) && KINDS.includes(d.kind as string) && typeof d.label === "string" && /^[\w$.\-/*]{1,80}$/.test(d.label) && typeof d.path === "string" && /^(\*|[\w$-]+)(\.(\*|[\w$-]+)){0,12}$/.test(d.path) && ["dollars", "cents"].includes(d.unit as string)) c.dataPaths.push({ kind: d.kind as ConfigKind, label: d.label, path: d.path, unit: d.unit as "dollars" | "cents" }); else problems.push("a data path is not valid");
  if (raw.currency != null) { c.currency = normaliseCurrency(raw.currency); if (!c.currency) problems.push("currency is not known"); }
  if (raw.variantParam != null) { if (typeof raw.variantParam === "string" && /^[\w-]{1,40}$/.test(raw.variantParam)) c.variantParam = raw.variantParam; else problems.push("variant parameter is not valid"); }
  if (raw.ready !== undefined) {
    const r = isObj(raw.ready) ? raw.ready : (problems.push("ready is not valid"), {} as Record<string, unknown>);
    if (r.selector != null) { if (safeSelector(r.selector)) c.ready.selector = r.selector; else problems.push("the ready selector is not valid"); }
    c.ready.settleMs = int(r.settleMs, 200, 5000, c.ready.settleMs, "settleMs"); c.ready.timeoutMs = int(r.timeoutMs, 2000, 25_000, c.ready.timeoutMs, "timeoutMs");
  }
  if (raw.block !== undefined) c.block = list("block", 3).filter((b): b is Blockable => ["image", "media", "font"].includes(b as string) || (problems.push("block can hold image, media and font"), false));
  for (const s of list("ignore", 10)) if (safeSelector(s)) c.ignore.push(s); else problems.push("an ignored part is not valid");
  if (raw.browser !== undefined) {
    const b = isObj(raw.browser) ? raw.browser : (problems.push("browser is not valid"), {} as Record<string, unknown>);
    for (const k of Object.keys(b)) if (!(k in c.browser)) problems.push(`browser.${k} is not a setting`); // There is no setting for another name or identity.
    c.browser.width = int(b.width, 320, 1920, c.browser.width, "width"); c.browser.height = int(b.height, 480, 1400, c.browser.height, "height");
    if (b.locale !== undefined) { if (typeof b.locale === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(b.locale)) c.browser.locale = b.locale; else problems.push("locale is not valid"); }
    if (b.timezone !== undefined) { try { new Intl.DateTimeFormat("en", { timeZone: String(b.timezone) }); c.browser.timezone = String(b.timezone); } catch { problems.push("time zone is not known"); } }
    if (b.visible !== undefined) { if (typeof b.visible === "boolean") c.browser.visible = b.visible; else problems.push("visible must be true or false"); }
  }
  return { config: c, problems };
}

const pathRule = (p: string) => new RegExp(`^${p.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}/?$`);

/**
 * Adds a store's saved configuration to its built-in adapter. Until a person has approved it, what it finds
 * carries reduced weight, and it is used only on test pages.
 */
export function withConfig(base: RetailerAdapter, c: AdapterConfig, revision: number, approved: boolean): RetailerAdapter {
  const rules = c.productPaths.map(pathRule), param = c.variantParam;
  return {
    ...base, version: `${base.version}+r${revision}`, config: c, requiresBrowser: base.requiresBrowser || c.method === "browser",
    selectors: [...base.selectors, ...c.selectors], validatedOn: approved ? "approved" : base.selectors.length ? base.validatedOn : null,
    isProductUrl: rules.length ? (u) => rules.some((r) => r.test(u.pathname)) || (base.isProductUrl?.(u) ?? false) : base.isProductUrl,
    ...(param ? { variantFromUrl: (u: URL) => u.searchParams.get(param), variantUrl: (u: URL, key: string) => { const n = new URL(u); n.searchParams.set(param, key); return n.href; } } : {}),
  };
}
