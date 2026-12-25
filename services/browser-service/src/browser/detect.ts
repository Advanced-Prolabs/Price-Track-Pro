/**
 * Page-state detection.
 *
 * Before any price is extracted the engine must know what kind of page it got:
 * a product page, a bot challenge, a hard block, an empty shell, or an error.
 * Getting this wrong is how a scraper ends up "finding" a price in a CAPTCHA
 * page or on an error screen. Every check here is deterministic and testable.
 */

export type PageKind =
  | "product"
  | "captcha"
  | "auth_required"
  | "access_denied"
  | "not_found"
  | "rate_limited"
  | "empty"
  | "server_error";

export interface PageSignals {
  httpStatus: number | null;
  html: string;
  finalUrl: string;
  /** Visible body text, already lower-cased by the caller or not; handled here. */
  bodyText: string;
  title: string;
}

export interface PageClassification {
  kind: PageKind;
  /** Human readable reason, stored in diagnostics. */
  reason: string;
  /** Vendor that produced the challenge when known. */
  captchaVendor?: string;
}

const CAPTCHA_SELECTORS: Array<{ selector: RegExp; vendor: string }> = [
  { selector: /g-recaptcha|recaptcha\/api\.js|google\.com\/recaptcha/i, vendor: "recaptcha" },
  { selector: /h-captcha|hcaptcha\.com/i, vendor: "hcaptcha" },
  { selector: /cf-challenge|challenges\.cloudflare\.com|cf_chl_opt|__cf_chl_/i, vendor: "cloudflare" },
  { selector: /px-captcha|perimeterx|_pxhd|px2/i, vendor: "perimeterx" },
  { selector: /datadome|geo\.captcha-delivery\.com/i, vendor: "datadome" },
  { selector: /akamai|_abck|ak_bmsc|bm-verify/i, vendor: "akamai" },
  { selector: /incapsula|incap_ses|visid_incap/i, vendor: "incapsula" },
  { selector: /ddos-guard|__ddg/i, vendor: "ddosguard" },
  { selector: /sucuri|sucuri-cloudproxy/i, vendor: "sucuri" },
  { selector: /captcha-delivery|captcha\b/i, vendor: "generic" },
];

const CAPTCHA_TEXT = [
  /are you a (robot|human)/i,
  /verify you are (a )?human/i,
  /complete the (security )?check/i,
  /checking your browser/i,
  /just a moment\.\.\./i,
  /please (enable|turn on) javascript and cookies/i,
  /access to this page has been denied/i,
  /press (and|&) hold/i,
  /unusual traffic/i,
  /confirm you are not a robot/i,
];

/**
 * Login-wall text. A page that says this is asking for credentials, not
 * refusing them: the distinction decides whether a human needs to sign in
 * (AUTHENTICATION_REQUIRED) or the store is blocking automated access
 * (ACCESS_RESTRICTED). Neither is ever worked around.
 */
const AUTH_REQUIRED_TEXT = [
  /sign in to (continue|view|see|access)/i,
  /please (sign|log) in/i,
  /you must be (signed|logged) in/i,
  /log ?in (is )?required/i,
  /login required/i,
  /sign in to your account/i,
  /members? only/i,
  /session (has )?expired/i,
  /your session timed out/i,
];

/** Markup that is a login form rather than an access denial. */
const AUTH_REQUIRED_MARKUP = /type=["']password["']|<form[^>]+(login|signin|sign-in)|name=["'](username|password|email)["']/i;

const ACCESS_DENIED_TEXT = [
  /access denied/i,
  /permission denied/i,
  /you (do not|don't) have permission/i,
  /forbidden/i,
  /bot detection/i,
  /automated access (is )?(not|isn't) (allowed|permitted)/i,
  /blocked by (our )?(security|firewall)/i,
  /request (was )?blocked/i,
];

/** Detects a bot challenge from HTML and visible text. */
export function detectCaptcha(html: string, bodyText: string): { detected: boolean; vendor?: string; reason?: string } {
  for (const { selector, vendor } of CAPTCHA_SELECTORS) {
    if (selector.test(html)) {
      // An Akamai/PerimeterX script on its own is only a signal; require a
      // textual cue too unless the challenge URL is unmistakable.
      if (["akamai", "perimeterx", "incapsula", "sucuri", "ddosguard"].includes(vendor)) {
        const textHit = CAPTCHA_TEXT.some((pattern) => pattern.test(bodyText));
        if (!textHit) continue;
      }
      return { detected: true, vendor, reason: `challenge markup (${vendor})` };
    }
  }
  for (const pattern of CAPTCHA_TEXT) {
    if (pattern.test(bodyText)) {
      return { detected: true, vendor: "generic", reason: `challenge text (${pattern.source})` };
    }
  }
  return { detected: false };
}

/**
 * Detects a login wall: HTTP 401, or a page that asks the visitor to sign in
 * (login form markup or login text). This is not an access denial and not a
 * challenge — the browser is being asked for credentials only a human has.
 */
export function detectAuthRequired(httpStatus: number | null, html: string, bodyText: string): boolean {
  if (httpStatus === 401) return true;
  // HTTP 403 is a hard block: the store refuses automated access outright.
  // Even when the block page carries a login form or "please sign in" text,
  // that is an access denial, not a request for credentials — a human signing
  // in would not lift it. 403 must stay ACCESS_RESTRICTED.
  if (httpStatus === 403) return false;
  if (AUTH_REQUIRED_TEXT.some((pattern) => pattern.test(bodyText))) return true;
  // A small page carrying a password form with no product content is a login wall.
  if (html.length < 6000 && AUTH_REQUIRED_MARKUP.test(html) && bodyText.trim().length < 400) return true;
  return false;
}

export function detectAccessDenied(httpStatus: number | null, html: string, bodyText: string): boolean {
  if (httpStatus === 403) return true;
  if (ACCESS_DENIED_TEXT.some((pattern) => pattern.test(bodyText))) return true;
  // A 200 page that is tiny and says forbidden is a soft block.
  return html.length < 2000 && /forbidden|denied|blocked/i.test(html);
}

export function detectNotFound(httpStatus: number | null, bodyText: string): boolean {
  if (httpStatus === 404 || httpStatus === 410) return true;
  return /page not found|404|this page (does not|doesn't) exist|no longer available/i.test(bodyText);
}

export function detectRateLimited(httpStatus: number | null, bodyText: string): boolean {
  if (httpStatus === 429) return true;
  return /too many requests|rate limit(ed)?|slow down/i.test(bodyText);
}

/** A page with no meaningful content: JS shell that never rendered. */
export function isEmptyPage(html: string, bodyText: string): boolean {
  const text = bodyText.trim();
  if (text.length >= 120) return false;
  if (html.length > 10_000 && /<script/i.test(html)) return true;
  // A shell whose only text is a "enable JavaScript" notice and which mounts
  // into an empty app container has not rendered a product page yet.
  if (text.length < 25 && /id=["']?(root|app|__next|__nuxt|main-app)/i.test(html)) return true;
  return text.length === 0 && !/<body/i.test(html);
}

/** Ordered classification: hard blocks before soft signals. */
export function classifyPage(signals: PageSignals): PageClassification {
  const { httpStatus, html, bodyText, title } = signals;
  const text = `${bodyText} ${title}`;

  const captcha = detectCaptcha(html, text);
  if (captcha.detected) {
    return { kind: "captcha", reason: captcha.reason ?? "bot challenge", captchaVendor: captcha.vendor };
  }
  if (detectRateLimited(httpStatus, text)) {
    return { kind: "rate_limited", reason: "HTTP 429 or rate-limit text" };
  }
  if (detectAuthRequired(httpStatus, html, text)) {
    return { kind: "auth_required", reason: httpStatus === 401 ? "HTTP 401" : "login wall text or form" };
  }
  if (detectAccessDenied(httpStatus, html, text)) {
    return { kind: "access_denied", reason: httpStatus === 403 ? "HTTP 403" : "access denied text" };
  }
  if (detectNotFound(httpStatus, text)) {
    return { kind: "not_found", reason: `HTTP ${httpStatus ?? "?"} or not-found text` };
  }
  if (httpStatus !== null && httpStatus >= 500) {
    return { kind: "server_error", reason: `HTTP ${httpStatus}` };
  }
  if (isEmptyPage(html, bodyText)) {
    return { kind: "empty", reason: "page rendered no usable content" };
  }
  return { kind: "product", reason: "page content available" };
}
