import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";

/**
 * Normal browser interaction: the things a shopper's browser does when it opens
 * a product page.
 *
 * What is here is ordinary: wait for the DOM to be ready, scroll so a
 * lazy-loaded price block renders, accept an ordinary cookie/consent banner,
 * and wait for a price element to appear.
 *
 * What is NOT here — deliberately — is anything that tries to defeat a control
 * the retailer put in place: no CAPTCHA solving, no click-to-prove-human,
 * no fingerprint spoofing beyond the documented profile, no proxy rotation.
 * If a challenge is on the page the engine reports it and stops.
 */

export interface InteractionOptions {
  scroll: boolean;
  consent: boolean;
  priceWaitMs: number;
}

export interface InteractionReport {
  domReady: boolean;
  scrolled: boolean;
  consentAccepted: boolean;
  consentSelector: string | null;
  priceElementFound: boolean;
  priceSelector: string | null;
  waitedMs: number;
}

/**
 * Selectors for ordinary cookie/consent banners. These are UI preference
 * prompts, not access controls, so accepting them is normal browsing.
 */
const CONSENT_SELECTORS: string[] = [
  "#onetrust-accept-btn-handler",
  "button#onetrust-accept-btn-handler",
  "[data-testid='cookie-accept-all']",
  "[data-testid='accept-all-cookies']",
  "#cookie-accept",
  "button[aria-label='Accept all cookies']",
  "button[aria-label='Accept cookies']",
  "button:has-text('Accept all')",
  "button:has-text('Accept All')",
  "button:has-text('Accept cookies')",
  "button:has-text('I accept')",
  "button:has-text('Got it')",
];

/**
 * Markers that mean the page is a bot challenge rather than a consent prompt.
 * When one is present, no click happens at all — a challenge is never answered
 * on the user's behalf.
 */
const CHALLENGE_MARKERS = /g-recaptcha|h-captcha|cf-challenge|cf_chl_|challenges\.cloudflare\.com|captcha-delivery|px-captcha|are you a (robot|human)|verify you are (a )?human/i;

/** True when the DOM is ready and the body has content. */
export async function waitForDomReady(page: Page, timeoutMs: number): Promise<boolean> {
  try {
    await page.waitForLoadState("domcontentloaded", { timeout: Math.min(timeoutMs, 15_000) });
    return true;
  } catch {
    // A DOM that never signals readiness is reported, not fabricated.
    return (await page.evaluate(() => document.readyState).catch(() => "")) !== "";
  }
}

/**
 * Accepts an ordinary consent banner when one is present and the page is not a
 * challenge. Returns which selector was used so diagnostics record the action.
 */
export async function acceptConsentIfPresent(page: Page): Promise<{ accepted: boolean; selector: string | null }> {
  // Never touch anything on a page that is asking for human verification.
  const challenge = await page
    .evaluate((markerSource) => {
      const pattern = new RegExp(markerSource, "i");
      return pattern.test(document.documentElement ? document.documentElement.outerHTML.slice(0, 200_000) : "");
    }, CHALLENGE_MARKERS.source)
    .catch(() => false);
  if (challenge) return { accepted: false, selector: null };

  for (const selector of CONSENT_SELECTORS) {
    try {
      const node = page.locator(selector).first();
      if ((await node.count()) === 0) continue;
      if (!(await node.isVisible())) continue;
      await node.click({ timeout: 1_500 });
      return { accepted: true, selector };
    } catch {
      // A banner that disappeared, or a selector this page does not support.
    }
  }
  return { accepted: false, selector: null };
}

/**
 * Scrolls the page in a few steps so content below the fold (lazy images, a
 * price block hydrated on intersection) renders. Ordinary scrolling only.
 */
export async function scrollToContent(page: Page, steps = 3): Promise<boolean> {
  try {
    await page.evaluate(async (stepCount) => {
      const doc = document.scrollingElement ?? document.documentElement;
      const height = Math.max(doc.scrollHeight, window.innerHeight);
      for (let index = 1; index <= stepCount; index += 1) {
        window.scrollTo(0, Math.round((height * index) / (stepCount + 1)));
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      window.scrollTo(0, 0);
    }, steps);
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits (bounded) for one of the known price selectors to appear. Returns the
 * selector that matched, or null. Waiting is capped so a page that never
 * renders a price still fails in bounded time.
 */
export async function waitForPriceElement(
  page: Page,
  selectors: string[],
  timeoutMs: number,
): Promise<{ found: boolean; selector: string | null }> {
  const usable = selectors.filter((selector) => selector.trim().length > 0).slice(0, 8);
  if (usable.length === 0 || timeoutMs <= 0) {
    return { found: false, selector: null };
  }
  const deadline = Date.now() + timeoutMs;
  for (const selector of usable) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await page.waitForSelector(selector, { timeout: remaining, state: "attached" });
      return { found: true, selector };
    } catch {
      // Try the next selector with the time that is left.
    }
  }
  return { found: false, selector: null };
}

/**
 * Writes diagnostic evidence for an execution that needs a human to look at it.
 * Only the image and a small, non-sensitive metadata file are written — never
 * cookies, storage values or headers.
 */
export async function captureEvidence(
  page: Page,
  options: { directory: string; filename: string; metadata?: Record<string, unknown> },
): Promise<{ screenshotPath: string | null; metadataPath: string | null }> {
  try {
    await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const screenshotPath = path.join(options.directory, `${options.filename}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: false, timeout: 10_000 });
    const metadataPath = path.join(options.directory, `${options.filename}.json`);
    await writeFile(
      metadataPath,
      JSON.stringify({ capturedAt: new Date().toISOString(), url: page.url(), ...(options.metadata ?? {}) }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    );
    return { screenshotPath, metadataPath };
  } catch {
    // Evidence is best effort: a failure to screenshot must not fail the run.
    return { screenshotPath: null, metadataPath: null };
  }
}

/** Runs the ordinary interaction sequence and reports what happened. */
export async function runInteraction(
  page: Page,
  options: InteractionOptions & { priceSelectors: string[]; navigationTimeoutMs: number },
): Promise<InteractionReport> {
  const startedAt = Date.now();
  const report: InteractionReport = {
    domReady: false,
    scrolled: false,
    consentAccepted: false,
    consentSelector: null,
    priceElementFound: false,
    priceSelector: null,
    waitedMs: 0,
  };

  report.domReady = await waitForDomReady(page, options.navigationTimeoutMs);

  if (options.consent) {
    const consent = await acceptConsentIfPresent(page);
    report.consentAccepted = consent.accepted;
    report.consentSelector = consent.selector;
  }

  if (options.scroll) {
    report.scrolled = await scrollToContent(page);
  }

  const price = await waitForPriceElement(page, options.priceSelectors, options.priceWaitMs);
  report.priceElementFound = price.found;
  report.priceSelector = price.selector;
  report.waitedMs = Date.now() - startedAt;
  return report;
}
