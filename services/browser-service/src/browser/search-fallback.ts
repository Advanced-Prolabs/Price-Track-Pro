import type { NetworkPolicy } from "../security/url-policy.js";
import type { BrowserEngine, NavigationSnapshot } from "./navigator.js";

/**
 * Search-engine fallback.
 *
 * Used only when the retailer page itself could not be read: a bot challenge, a
 * 403, an empty shell. The engine searches for the product title, opens the
 * result that belongs to the SAME retailer domain, and reads the price there.
 * It never accepts a price from an unrelated store, and it never invents one:
 * the result keeps its own sourceUrl so the receiving application can see
 * exactly where the number came from.
 */

export interface SearchFallbackOptions {
  enabled: boolean;
  maxAttempts: number;
  /** e.g. https://www.google.com/search?q={query} */
  engineUrl: string;
  /** Google Custom Search credentials; when present the JSON API is used instead of scraping. */
  cseApiKey?: string;
  cseId?: string;
}

export interface SearchHit {
  url: string;
  title: string;
  /** True when the hit is on the retailer domain we are monitoring. */
  sameDomain: boolean;
}

export interface SearchFallbackResult {
  used: boolean;
  engine: "google_cse" | "google" | "duckduckgo";
  query: string;
  hits: SearchHit[];
  /** The same-domain hit that was opened, if any. */
  chosenUrl: string | null;
  snapshot: NavigationSnapshot | null;
  reason: string;
}

export function buildSearchQuery(productName: string | null, domain: string): string {
  const name = (productName ?? "").replace(/[|]/g, " ").replace(/\s+/g, " ").trim();
  const site = domain.replace(/^www\./, "");
  return `${name} site:${site} price`.trim();
}

/**
 * Extracts result links from a Google results page. Google wraps links in
 * /url?q=<target>; older layouts expose them directly.
 */
export function extractGoogleResultUrls(html: string): string[] {
  const urls: string[] = [];
  const push = (value: string): void => {
    try {
      const decoded = decodeURIComponent(value.replace(/&amp;/g, "&"));
      const parsed = new URL(decoded);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      if (/(^|\.)google\.[a-z.]+$/.test(parsed.hostname)) return;
      if (!urls.includes(parsed.toString())) urls.push(parsed.toString());
    } catch {
      /* not a URL */
    }
  };
  for (const match of html.matchAll(/\/url\?q=([^&"']+)/g)) push(match[1]!);
  for (const match of html.matchAll(/href="(https?:\/\/[^"]+)"/g)) push(match[1]!);
  return urls.slice(0, 40);
}

export function extractDuckDuckGoResultUrls(html: string): string[] {
  const urls: string[] = [];
  for (const match of html.matchAll(/uddg=([^&"']+)/g)) {
    try {
      const decoded = decodeURIComponent(match[1]!);
      if (/duckduckgo\.com/.test(decoded)) continue;
      if (!urls.includes(decoded)) urls.push(decoded);
    } catch {
      /* skip */
    }
  }
  return urls.slice(0, 40);
}

function sameSite(url: string, domain: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const target = domain.toLowerCase().replace(/^www\./, "");
    return host === target || host.endsWith(`.${target}`);
  } catch {
    return false;
  }
}

/** Google Custom Search (official JSON API) — preferred when credentials exist. */
async function searchViaCse(query: string, options: SearchFallbackOptions): Promise<SearchHit[]> {
  const url = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(options.cseApiKey ?? "")}&cx=${encodeURIComponent(options.cseId ?? "")}&q=${encodeURIComponent(query)}&num=10`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Google CSE returned HTTP ${response.status}`);
  const body = (await response.json()) as { items?: Array<{ link?: string; title?: string }> };
  return (body.items ?? []).filter((item) => typeof item.link === "string").map((item) => ({
    url: item.link!,
    title: item.title ?? "",
    sameDomain: false,
  }));
}

/**
 * Runs the fallback: search, pick the same-domain hit, open it.
 * Returns used=false when disabled or when no same-domain result was found.
 */
export async function searchFallback(
  browser: BrowserEngine,
  policy: NetworkPolicy,
  input: { productName: string | null; domain: string },
  options: SearchFallbackOptions,
): Promise<SearchFallbackResult> {
  const query = buildSearchQuery(input.productName, input.domain);
  const base: SearchFallbackResult = {
    used: false,
    engine: "google",
    query,
    hits: [],
    chosenUrl: null,
    snapshot: null,
    reason: "not attempted",
  };

  if (!options.enabled) return { ...base, reason: "search fallback disabled" };
  if (options.maxAttempts <= 0) return { ...base, reason: "no search attempts allowed" };
  if (!input.productName || input.productName.trim().length < 4) {
    return { ...base, reason: "no product name to search for" };
  }
  void policy;

  let hits: SearchHit[] = [];
  let engine: SearchFallbackResult["engine"] = "google";
  let lastError = "";

  if (options.cseApiKey && options.cseId) {
    try {
      engine = "google_cse";
      hits = await searchViaCse(query, options);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  if (hits.length === 0) {
    try {
      engine = "google";
      const searchUrl = options.engineUrl.replace("{query}", encodeURIComponent(query));
      const snapshot = await browser.navigate(searchUrl, {});
      hits = extractGoogleResultUrls(snapshot.html).map((url) => ({ url, title: "", sameDomain: false }));
      if (hits.length === 0) {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
        const ddg = await browser.navigate(ddgUrl, {});
        const ddgHits = extractDuckDuckGoResultUrls(ddg.html).map((url) => ({ url, title: "", sameDomain: false }));
        if (ddgHits.length > 0) {
          engine = "duckduckgo";
          hits = ddgHits;
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  hits = hits.map((hit) => ({ ...hit, sameDomain: sameSite(hit.url, input.domain) }));
  const sameDomainHits = hits.filter((hit) => hit.sameDomain);

  if (sameDomainHits.length === 0) {
    return {
      ...base,
      engine,
      hits,
      reason: lastError
        ? `search failed (${lastError}); no same-domain result`
        : "search returned no result on the monitored domain",
    };
  }

  // Open the first same-domain result. If it is a different product page, the
  // extraction will fail rather than reporting a wrong price.
  const chosen = sameDomainHits[0]!;
  try {
    const snapshot = await browser.navigate(chosen.url, {});
    return {
      used: true,
      engine,
      query,
      hits,
      chosenUrl: chosen.url,
      snapshot,
      reason: "opened same-domain search result",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, engine, hits, chosenUrl: chosen.url, reason: `could not open search result: ${message}` };
  }
}
