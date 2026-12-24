import type { Browser, BrowserContext, Page, Request, Route } from "playwright";
import { chromium } from "playwright";
import type { NetworkPolicy } from "../security/url-policy.js";
import { HostPolicyCache } from "./request-policy.js";
import { buildInitScript, createBrowserProfile, humanPauseMs, type BrowserProfile } from "./humanize.js";
import { classifyPage, type PageClassification } from "./detect.js";

/**
 * The Playwright layer.
 *
 * One Chromium process is shared; every execution gets its own context (cookie
 * jar, storage, viewport) so sessions never leak between monitors or runs.
 * Every outbound request is checked against the destination policy before it is
 * allowed, including subresources and redirects. A snapshot of what happened is
 * returned so the executor can classify failures and record diagnostics.
 */

export interface BrowserOptions {
  headless: boolean;
  navigationTimeoutMs: number;
  waitAfterLoadMs: number;
  maxContexts: number;
  sandbox: boolean;
  proxyUrl?: string;
}

export interface NavigateOptions {
  /** Wait for one of these selectors before reading the page. */
  waitForSelectors?: string[];
  /** Extra time to let a price widget render. */
  extraWaitMs?: number;
  /** Let the caller abort early (execution timeout). */
  signal?: AbortSignal;
}

export interface NavigationSnapshot {
  requestedUrl: string;
  finalUrl: string;
  httpStatus: number | null;
  html: string;
  title: string;
  bodyText: string;
  classification: PageClassification;
  redirects: Array<{ from: string; to: string; status: number }>;
  blockedRequests: Array<{ url: string; reason: string }>;
  /**
   * Set when the navigation was refused by the destination policy: the policy
   * code (BLOCKED_DESTINATION, BLOCKED_REDIRECT, DNS_FAILURE, INVALID_URL,
   * DOMAIN_NOT_ALLOWED) that ended it. Lets the executor report the exact
   * reason instead of a generic access restriction.
   */
  blockedCode?: string;
  timings: { startedAt: string; loadedAt: string; durationMs: number };
  /** Headers of the main document response. */
  headers: Record<string, string>;
}

export interface BrowserLike {
  close(): Promise<void>;
  newPage(): Promise<Page>;
}

/**
 * Picks a user agent and viewport, and applies the init script that removes
 * the most obvious headless tells.
 */
export async function createContext(browser: Browser, profile?: BrowserProfile, proxy?: string): Promise<BrowserContext> {
  const p = profile ?? createBrowserProfile();
  const context = await browser.newContext({
    userAgent: p.userAgent,
    viewport: p.viewport,
    screen: p.screen,
    deviceScaleFactor: p.deviceScaleFactor,
    locale: p.locale,
    timezoneId: p.timezoneId,
    colorScheme: p.colorScheme,
    isMobile: false,
    hasTouch: false,
    javaScriptEnabled: true,
    ignoreHTTPSErrors: false,
    extraHTTPHeaders: {
      "Accept-Language": `${p.locale},en;q=0.9`,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Upgrade-Insecure-Requests": "1",
      "Sec-Fetch-Site": "none",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-User": "?1",
      "Sec-Fetch-Dest": "document",
    },
    ...(proxy ? { proxy: { server: proxy } } : {}),
  });
  await context.addInitScript({ content: buildInitScript(p) });
  return context;
}

export class BrowserEngine {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private activeContexts = 0;
  private readonly policyCache: HostPolicyCache;
  private closed = false;

  constructor(
    private readonly options: BrowserOptions,
    private readonly policy: NetworkPolicy,
  ) {
    this.policyCache = new HostPolicyCache(policy);
  }

  private async launch(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.launching) return this.launching;
    this.launching = chromium
      .launch({
        headless: this.options.headless,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-dev-shm-usage",
          "--disable-background-timer-throttling",
          "--disable-backgrounding-occluded-windows",
          "--disable-renderer-backgrounding",
          "--metrics-recording-only",
          ...(this.options.sandbox ? [] : ["--no-sandbox"]),
        ],
        proxy: this.options.proxyUrl ? { server: this.options.proxyUrl } : undefined,
        timeout: 30_000,
      })
      .then((browser) => {
        this.browser = browser;
        this.launching = null;
        browser.on("disconnected", () => {
          this.browser = null;
        });
        return browser;
      })
      .catch((error) => {
        this.launching = null;
        throw error;
      });
    return this.launching;
  }

  async ensureBrowser(): Promise<Browser> {
    return this.launch();
  }

  /** Acquires a context with a ceiling on how many may run at once. */
  private async withContext<T>(fn: (context: BrowserContext, profile: BrowserProfile) => Promise<T>): Promise<T> {
    while (this.activeContexts >= this.options.maxContexts) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const browser = await this.launch();
    this.activeContexts += 1;
    const profile = createBrowserProfile();
    const context = await createContext(browser, profile, this.options.proxyUrl);
    try {
      return await fn(context, profile);
    } finally {
      this.activeContexts -= 1;
      await context.close().catch(() => {});
    }
  }

  /**
   * Opens a URL, enforces the destination policy on every request, waits for
   * the page to settle, and returns a full snapshot.
   */
  async navigate(url: string, options: NavigateOptions = {}): Promise<NavigationSnapshot> {
    // Fail fast on the initial URL before any browser work.
    const initial = await this.policyCache.check(url, { mainFrame: true });
    if (!initial.allowed) {
      return this.blockedSnapshot(url, initial.reason ?? "destination not allowed", initial.code ?? "BLOCKED_DESTINATION");
    }

    return this.withContext<NavigationSnapshot>(async (context) => {
      const page = await context.newPage();
      const redirects: NavigationSnapshot["redirects"] = [];
      const blocked: Array<{ url: string; reason: string; code?: NavigationSnapshot["blockedCode"] }> = [];
      const mainRequests = new Map<Request, { url: string }>();
      const startedAt = Date.now();

      await page.route("**/*", async (route: Route) => {
        const request = route.request();
        const requestUrl = request.url();
        const isNavigation = request.isNavigationRequest();
        const decision = await this.policyCache.check(requestUrl, { mainFrame: isNavigation });
        if (!decision.allowed) {
          blocked.push({ url: requestUrl, reason: decision.reason ?? "blocked", code: decision.code });
          // A blocked document navigation becomes a 403 the page can see.
          await route.abort("blockedbyclient").catch(() => {});
          return;
        }
        await route.continue().catch(() => {});
      });

      page.on("request", (request) => {
        if (request.isNavigationRequest()) mainRequests.set(request, { url: request.url() });
      });
      page.on("response", (response) => {
        const request = response.request();
        if (!request.isNavigationRequest()) return;
        const status = response.status();
        if (status >= 300 && status < 400) {
          const location = response.headers()["location"];
          if (location) redirects.push({ from: request.url(), to: location, status });
        }
      });

      if (options.signal) {
        options.signal.addEventListener("abort", () => {
          void page.close().catch(() => {});
        });
      }

      let response;
      try {
        response = await page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: this.options.navigationTimeoutMs,
        });
      } catch (error) {
        // A policy refusal during navigation surfaces here either as a Chromium
        // block error or — when the refused hop was a redirect — as a navigation
        // timeout, because the aborted request never completes. In both cases the
        // policy decision is the real cause, so it is reported instead of the
        // generic failure.
        if (blocked.length > 0) {
          const first = blocked[0]!;
          const code = first.code ?? "BLOCKED_DESTINATION";
          return this.blockedSnapshot(
            url,
            first.reason,
            // A request that was refused part-way through navigation is a
            // redirect (or subresource) refusal, not the monitor's own URL.
            code === "BLOCKED_DESTINATION" && redirects.length > 0 ? "BLOCKED_REDIRECT" : code,
            startedAt,
          );
        }
        throw error;
      }

      // Let the page settle: network idle when it happens, then a short pause,
      // then, when selectors are known, wait (bounded) for one of them.
      await page.waitForLoadState("networkidle", { timeout: Math.min(8000, this.options.navigationTimeoutMs) }).catch(() => {});
      const waitForSelectors = (options.waitForSelectors ?? []).filter(Boolean);
      if (waitForSelectors.length > 0) {
        await Promise.race([
          page.waitForSelector(waitForSelectors.join(","), { timeout: Math.min(8000, this.options.navigationTimeoutMs) }).catch(() => null),
          new Promise((resolve) => setTimeout(resolve, Math.min(8000, this.options.navigationTimeoutMs))),
        ]);
      }
      await page.waitForTimeout(Math.min(this.options.waitAfterLoadMs, 10_000) + (options.extraWaitMs ?? 0));

      const html = await page.content().catch(() => "");
      const title = await page.title().catch(() => "");
      const bodyText = await page
        .evaluate(() => (document.body ? document.body.innerText : ""))
        .catch(() => "");
      const finalUrl = page.url();
      const status = response?.status() ?? null;
      const headers = response ? await response.allHeaders().catch(() => ({}) as Record<string, string>) : {};

      const classification = classifyPage({ httpStatus: status, html, finalUrl, bodyText, title });
      const loadedAt = Date.now();

      return {
        requestedUrl: url,
        finalUrl,
        httpStatus: status,
        html,
        title,
        bodyText,
        classification,
        redirects,
        blockedRequests: blocked.map((entry) => ({ url: entry.url, reason: entry.reason })),
        timings: {
          startedAt: new Date(startedAt).toISOString(),
          loadedAt: new Date(loadedAt).toISOString(),
          durationMs: loadedAt - startedAt,
        },
        headers,
      };
    });
  }

  private blockedSnapshot(url: string, reason: string, code: string, startedAt = Date.now()): NavigationSnapshot {
    return {
      requestedUrl: url,
      finalUrl: url,
      httpStatus: null,
      html: "",
      title: "",
      bodyText: "",
      classification: { kind: "access_denied", reason: `${code}: ${reason}` },
      redirects: [],
      blockedRequests: [{ url, reason }],
      blockedCode: code,
      timings: { startedAt: new Date(startedAt).toISOString(), loadedAt: new Date().toISOString(), durationMs: Date.now() - startedAt },
      headers: {},
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => {});
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/** Small helper used by tests: is Chromium importable in this environment? */
export async function chromiumAvailable(): Promise<boolean> {
  try {
    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    await browser.close();
    return true;
  } catch {
    return false;
  }
}

export { humanPauseMs };
