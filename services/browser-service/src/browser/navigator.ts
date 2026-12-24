import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import { chromium } from "playwright";
import type { NetworkPolicy } from "../security/url-policy.js";
import { HostPolicyCache } from "./request-policy.js";
import { buildInitScript, createBrowserProfile, humanPauseMs, type BrowserProfile } from "./humanize.js";
import { classifyPage, type PageClassification } from "./detect.js";
import { captureEvidence, runInteraction, type InteractionReport } from "./interact.js";
import { ProfileStore, summarizeStorageState, type StorageStateLike } from "./profile-store.js";

/**
 * The Playwright layer.
 *
 * A persistent profile per retailer (per owner) is what makes this a shopper's
 * browser rather than a scraper: cookies, localStorage, sessionStorage, the
 * HTTP cache and keep-alive connections survive between runs and across
 * restarts, so a session the user established with a retailer keeps working.
 *
 * Every profile is a Chromium user-data directory under the configured storage
 * root. Profiles are isolated from each other: two unrelated users never share
 * a cookie jar. A portable, encrypted snapshot of the session is written after
 * each run so the profile can be restored and its age/expiry assessed.
 *
 * Every outbound request is still checked against the destination policy —
 * subresources, XHR and every redirect hop — before the browser connects to it.
 */

export interface BrowserOptions {
  headless: boolean;
  navigationTimeoutMs: number;
  waitAfterLoadMs: number;
  maxContexts: number;
  sandbox: boolean;
  proxyUrl?: string;
  /** When set with `persistent`, profiles live as directories under this root. */
  storageDir?: string;
  /** Key material for the encrypted session snapshots. */
  sessionSecret?: string;
  /** Maximum number of persistent profiles kept open at once (LRU eviction). */
  profileMaxCount?: number;
  /** Use a persistent Chromium profile per retailer instead of a throwaway context. */
  persistent?: boolean;
  /** Where failure evidence (screenshots) is written. */
  diagnosticsDir?: string;
  screenshotOnFailure?: boolean;
  scrollEnabled?: boolean;
  consentHandling?: boolean;
  priceWaitMs?: number;
}

export interface NavigateOptions {
  /** Wait for one of these selectors before reading the page. */
  waitForSelectors?: string[];
  /** Extra time to let a price widget render. */
  extraWaitMs?: number;
  /** Let the caller abort early (execution timeout). */
  signal?: AbortSignal;
  /**
   * Persistent profile to use. When omitted the referral is ephemeral: a
   * throwaway context is created and discarded, which is what search-engine
   * fallback and unit tests want.
   */
  profileId?: string;
  /** Extra selectors purely for waiting on a price element. */
  priceSelectors?: string[];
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
  /** What the ordinary browser interaction did (ready, scroll, consent, price wait). */
  interaction?: InteractionReport;
  /** Which profile served the page and what session material it holds (counts only). */
  session?: {
    profileId: string | null;
    persistent: boolean;
    existedBefore: boolean;
    cookieCount: number;
    originCount: number;
  };
  /** Parsed HTTP Retry-After on the response, when the retailer sent one. */
  retryAfterMs?: number | null;
  /** Screenshot/metadata paths for failure evidence, when one was written. */
  evidence?: { screenshotPath: string | null; metadataPath: string | null };
}

export interface BrowserLike {
  close(): Promise<void>;
  newPage(): Promise<Page>;
}

interface OpenProfile {
  profileId: string;
  context: BrowserContext;
  browser: Browser | null;
  lastUsedAt: number;
}

interface ContextHandle {
  context: BrowserContext;
  profile: BrowserProfile;
  profileId: string | null;
  persistent: boolean;
  existedBefore: boolean;
}

/**
 * Picks a user agent and viewport, and applies the init script that removes
 * the most obvious headless tells. Shared by the persistent and ephemeral
 * paths so both present the same browser.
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
      // Sec-Fetch-* are deliberately NOT set here. Chromium fills them in per
      // request, and forcing "Sec-Fetch-Dest: document" onto every request makes
      // it reject subresources (images, XHR) with net::ERR_INVALID_ARGUMENT
      // before interception — so those requests were never policy-checked.
    },
    ...(proxy ? { proxy: { server: proxy } } : {}),
  });
  await context.addInitScript({ content: buildInitScript(p) });
  return context;
}

/** Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - now);
}

export class BrowserEngine {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private activeContexts = 0;
  private readonly policyCache: HostPolicyCache;
  private closed = false;
  private readonly profiles = new Map<string, OpenProfile>();
  private readonly profileLaunches = new Map<string, Promise<OpenProfile>>();
  private readonly store: ProfileStore | null;
  private ephemeralDir: string | null = null;
  private ephemeralProfileCount = 0;

  constructor(
    private readonly options: BrowserOptions,
    private readonly policy: NetworkPolicy,
  ) {
    this.policyCache = new HostPolicyCache(policy);
    this.store =
      options.storageDir && options.sessionSecret
        ? new ProfileStore({ root: options.storageDir, secret: options.sessionSecret })
        : null;
  }

  private get persistentMode(): boolean {
    return Boolean(this.options.persistent && this.store);
  }

  /** The store backing the persistent profiles, for retention and inspection. */
  get profileStore(): ProfileStore | null {
    return this.store;
  }

  private launchArgs(): string[] {
    return [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--metrics-recording-only",
      ...(this.options.sandbox ? [] : ["--no-sandbox"]),
    ];
  }

  private async launch(): Promise<Browser> {
    if (this.browser && this.browser.isConnected()) return this.browser;
    if (this.launching) return this.launching;
    this.launching = chromium
      .launch({
        headless: this.options.headless,
        args: this.launchArgs(),
        proxy: this.options.proxyUrl ? { server: this.options.proxyUrl } : undefined,
        timeout: 30_000,
      })
      .then((browser) => {
        this.browser = browser;
        this.launching = null;
        browser.on("disconnected", () => {
          if (this.browser === browser) this.browser = null;
        });
        return browser;
      })
      .catch((error) => {
        this.launching = null;
        throw error;
      });
    return this.launching;
  }

  /**
   * The Chromium instance the engine is currently using: the shared browser
   * when one is running, otherwise the most recently used persistent profile's
   * browser, otherwise a freshly launched one.
   */
  async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    const open = [...this.profiles.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt)[0];
    if (open?.browser?.isConnected()) return open.browser;
    return this.launch();
  }

  /** Returns an open persistent profile, launching it when necessary. */
  private async openProfile(profileId: string): Promise<OpenProfile> {
    const store = this.store;
    if (!store) throw new Error("persistent mode requires a profile store");
    const existing = this.profiles.get(profileId);
    if (existing) {
      if (existing.browser?.isConnected()) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
      // The browser behind this profile died (crash, or an external kill).
      this.profiles.delete(profileId);
      await existing.context.close().catch(() => {});
    }
    const pending = this.profileLaunches.get(profileId);
    if (pending) return pending;

    const launch = (async (): Promise<OpenProfile> => {
      await store.ensure(profileId);
      const p = createBrowserProfile();
      const context = await chromium.launchPersistentContext(path.join(store.rootDir, "browser-profiles", profileId), {
        headless: this.options.headless,
        args: this.launchArgs(),
        proxy: this.options.proxyUrl ? { server: this.options.proxyUrl } : undefined,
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
        },
        timeout: 30_000,
      });
      await context.addInitScript({ content: buildInitScript(p) });
      const open: OpenProfile = {
        profileId,
        context,
        browser: context.browser(),
        lastUsedAt: Date.now(),
      };
      this.profiles.set(profileId, open);
      await this.enforceProfileLimit(profileId);
      return open;
    })();

    this.profileLaunches.set(profileId, launch);
    try {
      return await launch;
    } finally {
      this.profileLaunches.delete(profileId);
    }
  }

  /** Closes the least recently used profiles beyond the configured ceiling. */
  private async enforceProfileLimit(keepProfileId: string): Promise<void> {
    const limit = Math.max(1, this.options.profileMaxCount ?? 4);
    while (this.profiles.size > limit) {
      const candidates = [...this.profiles.values()]
        .filter((entry) => entry.profileId !== keepProfileId)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      const victim = candidates[0];
      if (!victim) break;
      this.profiles.delete(victim.profileId);
      await this.persistSnapshot(victim.profileId, victim.context).catch(() => {});
      await victim.context.close().catch(() => {});
    }
  }

  /** Writes the encrypted session snapshot for a profile. */
  private async persistSnapshot(profileId: string, context: BrowserContext): Promise<void> {
    if (!this.store) return;
    const state = (await context.storageState()) as unknown as StorageStateLike;
    await this.store.saveState(profileId, state);
  }

  private async createEphemeralDir(): Promise<string> {
    if (!this.ephemeralDir) {
      this.ephemeralDir = await mkdtemp(path.join(os.tmpdir(), "pt-browser-ephemeral-"));
    }
    this.ephemeralProfileCount += 1;
    return path.join(this.ephemeralDir, `eph-${this.ephemeralProfileCount}`);
  }

  /** Resolves the context to use for one navigation. */
  private async acquireContext(profileId: string | null): Promise<ContextHandle> {
    if (profileId && this.persistentMode) {
      const existedBefore = await this.store!.exists(profileId);
      const open = await this.openProfile(profileId);
      return { context: open.context, profile: createBrowserProfile(), profileId, persistent: true, existedBefore };
    }
    // Ephemeral: a throwaway context, used when no retailer session is bound to
    // the monitor (and by search fallback, which must not touch a retailer's
    // stored session).
    const browser = await this.launch();
    const profile = createBrowserProfile();
    const context = await createContext(browser, profile, this.options.proxyUrl);
    return { context, profile, profileId: null, persistent: false, existedBefore: false };
  }

  /**
   * Acquires a context with a ceiling on how many may run at once, releases the
   * ephemeral context afterwards, and persists the session snapshot for a
   * persistent profile.
   */
  private async withContext<T>(
    profileId: string | null,
    fn: (handle: ContextHandle, page: Page) => Promise<T>,
  ): Promise<T> {
    while (this.activeContexts >= this.options.maxContexts) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.activeContexts += 1;
    let handle: ContextHandle | null = null;
    let page: Page | null = null;
    try {
      handle = await this.acquireContext(profileId);
      page = handle.persistent ? await this.openPage(handle.context) : await handle.context.newPage();
      return await fn(handle, page);
    } finally {
      try {
        if (page) {
          await page.close().catch(() => {});
        }
      } finally {
        if (handle) {
          if (handle.persistent && handle.profileId) {
            await this.persistSnapshot(handle.profileId, handle.context).catch(() => {});
          } else {
            await handle.context.close().catch(() => {});
          }
        }
        this.activeContexts -= 1;
      }
    }
  }

  /** A persistent context always has a default page; reuse it rather than leak one. */
  private async openPage(context: BrowserContext): Promise<Page> {
    const existing = context.pages().find((candidate) => !candidate.isClosed());
    if (existing) return existing;
    return context.newPage();
  }

  /**
   * Opens a URL, enforces the destination policy on every request, drives the
   * ordinary browser interaction, and returns a full snapshot.
   */
  async navigate(url: string, options: NavigateOptions = {}): Promise<NavigationSnapshot> {
    // Fail fast on the initial URL before any browser work.
    const initial = await this.policyCache.check(url, { mainFrame: true });
    if (!initial.allowed) {
      return this.blockedSnapshot(url, initial.reason ?? "destination not allowed", initial.code ?? "BLOCKED_DESTINATION");
    }

    const profileId = options.profileId ?? null;
    return this.withContext(profileId, async (handle, page) => {
      const context = handle.context;
      const redirects: NavigationSnapshot["redirects"] = [];
      const blocked: Array<{ url: string; reason: string; code?: NavigationSnapshot["blockedCode"] }> = [];
      const startedAt = Date.now();

      const recordBlocked = (blockedUrl: string, reason: string, code?: NavigationSnapshot["blockedCode"]): void => {
        if (blocked.some((entry) => entry.url === blockedUrl)) return;
        blocked.push({ url: blockedUrl, reason, code });
      };

      // Every request the page makes is checked before it leaves the browser —
      // subresources, XHR and, critically, every redirect hop to.
      //
      // This uses CDP's Fetch domain at the request stage rather than
      // page.route(): CDP sees each redirect hop (marked with
      // `redirectedRequestId`), and it does not disable Chromium's HTTP cache.
      // page.route() does bypass the cache, which would defeat the realistic
      // connection reuse a persistent shopper browser depends on.
      const cdp = await context.newCDPSession(page);
      cdp.on("Fetch.requestPaused", (event) => {
        void (async () => {
          const requestUrl = event.request.url;
          const isNavigation = event.resourceType === "Document";
          const decision = await this.policyCache.check(requestUrl, { mainFrame: isNavigation });
          if (!decision.allowed) {
            // A request that exists because an earlier response redirected here
            // carries `redirectedRequestId`: that refusal is a redirect refusal.
            const code =
              event.redirectedRequestId && decision.code === "BLOCKED_DESTINATION"
                ? "BLOCKED_REDIRECT"
                : decision.code;
            recordBlocked(requestUrl, decision.reason ?? "blocked", code);
            await cdp
              .send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" })
              .catch(() => {});
            return;
          }
          await cdp.send("Fetch.continueRequest", { requestId: event.requestId }).catch(() => {});
        })();
      });
      await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      const detach = async (): Promise<void> => {
        await cdp.detach().catch(() => {});
      };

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
        if (blocked.length > 0) {
          await detach();
          const first = blocked[0]!;
          const code = first.code ?? "BLOCKED_DESTINATION";
          return this.blockedSnapshot(
            url,
            first.reason,
            code === "BLOCKED_DESTINATION" && redirects.length > 0 ? "BLOCKED_REDIRECT" : code,
            startedAt,
            blocked.map((entry) => ({ url: entry.url, reason: entry.reason })),
          );
        }
        await detach();
        throw error;
      }

      // Ordinary browser interaction: wait for the DOM, accept an ordinary
      // consent banner, scroll so lazy price blocks render, and wait (bounded)
      // for a price element. Never an interaction that answers a bot challenge.
      const priceSelectors = (options.priceSelectors ?? options.waitForSelectors ?? []).filter(Boolean);
      const interaction = await runInteraction(page, {
        scroll: options && this.options.scrollEnabled !== false,
        consent: this.options.consentHandling !== false,
        priceWaitMs: this.options.priceWaitMs ?? 6000,
        priceSelectors,
        navigationTimeoutMs: this.options.navigationTimeoutMs,
      });

      // Let the page settle, then apply the configured post-load wait.
      await page.waitForLoadState("networkidle", { timeout: Math.min(8000, this.options.navigationTimeoutMs) }).catch(() => {});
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

      // Evidence is captured while the page is still open, and only for a page
      // that needs a human to look at it. No secrets are written.
      let evidence: NavigationSnapshot["evidence"];
      if (classification.kind !== "product" && this.options.screenshotOnFailure !== false && this.options.diagnosticsDir) {
        evidence = await captureEvidence(page, {
          directory: this.options.diagnosticsDir,
          filename: `exec-${new Date(startedAt).toISOString().replace(/[:.]/g, "-")}`,
          metadata: {
            classification: classification.kind,
            httpStatus: status,
            blockedRequests: blocked.map((entry) => entry.url).slice(0, 5),
          },
        });
      }

      // Session material summary: counts only, never cookie values.
      let sessionSummary: NavigationSnapshot["session"];
      if (handle.persistent && handle.profileId) {
        const state = await context
          .storageState()
          .then((value) => value as unknown as StorageStateLike)
          .catch(() => null);
        const summary = summarizeStorageState(state);
        sessionSummary = {
          profileId: handle.profileId,
          persistent: true,
          existedBefore: handle.existedBefore,
          cookieCount: summary.cookieCount,
          originCount: summary.originCount,
        };
      }

      await detach();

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
        interaction,
        ...(sessionSummary ? { session: sessionSummary } : {}),
        retryAfterMs: parseRetryAfterMs(headers["retry-after"]),
        ...(evidence ? { evidence } : {}),
      };
    });
  }

  private blockedSnapshot(
    url: string,
    reason: string,
    code: string,
    startedAt = Date.now(),
    blockedRequests?: NavigationSnapshot["blockedRequests"],
  ): NavigationSnapshot {
    return {
      requestedUrl: url,
      finalUrl: url,
      httpStatus: null,
      html: "",
      title: "",
      bodyText: "",
      classification: { kind: "access_denied", reason: `${code}: ${reason}` },
      redirects: [],
      blockedRequests: blockedRequests ?? [{ url, reason }],
      blockedCode: code,
      timings: { startedAt: new Date(startedAt).toISOString(), loadedAt: new Date().toISOString(), durationMs: Date.now() - startedAt },
      headers: {},
    };
  }

  /**
   * Closes one persistent profile (used when a session is retired or its
   * profile is cleaned up). Releasing the profile directory does not delete it.
   */
  async closeProfile(profileId: string): Promise<void> {
    const open = this.profiles.get(profileId);
    if (!open) return;
    this.profiles.delete(profileId);
    await this.persistSnapshot(profileId, open.context).catch(() => {});
    await open.context.close().catch(() => {});
  }

  /** Ids of the profiles currently open (for retention sweeps). */
  openProfileIds(): string[] {
    return [...this.profiles.keys()];
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const open of [...this.profiles.values()]) {
      await this.persistSnapshot(open.profileId, open.context).catch(() => {});
      await open.context.close().catch(() => {});
    }
    this.profiles.clear();
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => {});
    if (this.ephemeralDir) {
      const dir = this.ephemeralDir;
      this.ephemeralDir = null;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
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
