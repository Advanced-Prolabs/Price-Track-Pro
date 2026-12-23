import type { FailureReason, PageSnapshot } from "./types";

export interface AccessVerdict { blocked: boolean; reason: FailureReason | null; detail: string; retryAfterSeconds: number | null }

const CHALLENGE = [
  /just a moment\.\.\./i, /attention required!? \| cloudflare/i, /verify (that )?you('| a)re (a )?human/i, /are you a (human|robot)/i,
  /pardon our interruption/i, /press (&|and) hold/i, /access to this page has been denied/i, /unusual traffic from your/i,
  /enable javascript and cookies to continue/i, /verify(ing)? your connection/i, /connection needs to be verified/i, /please enable js and disable any ad blocker/i, /request unsuccessful\. incapsula/i, /please complete the security check/i,
];
const CHALLENGE_MARKUP = [
  /captcha-delivery\.com/i, /id=["']px-captcha/i, /_Incapsula_Resource/i, /cf-chl-|cdn-cgi\/challenge-platform\/h\//i, /id=["']challenge-(form|running|stage)/i, /sec-if-cpt-container|bm-verify/i,
];

/**
 * Recognises a site refusing automated access. The caller stops: it does not retry with a
 * different browser, address or identity.
 */
export function assessAccess(page: Pick<PageSnapshot, "status" | "headers" | "html" | "finalUrl">): AccessVerdict {
  const no = (reason: FailureReason, detail: string, retryAfterSeconds: number | null = null): AccessVerdict => ({ blocked: true, reason, detail, retryAfterSeconds });
  const retry = parseRetryAfter(page.headers["retry-after"]);
  if (page.status === 429) return no("rate_limited", "HTTP 429", retry ?? 3600);
  if (page.headers["cf-mitigated"]) return no("challenge", "cf-mitigated header");
  const title = /<title[^>]*>([^<]{0,200})/i.exec(page.html)?.[1]?.trim() ?? "";
  const visible = page.html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  // Large, normal pages mention CAPTCHA for their contact forms. Only a page that is nothing else counts.
  const thin = visible.length < 1500;
  const hit = CHALLENGE.find((re) => re.test(title) || (thin && re.test(visible)));
  if (hit) return no("challenge", `challenge text: ${title || visible.slice(0, 80)}`);
  if (thin && CHALLENGE_MARKUP.some((re) => re.test(page.html))) return no("challenge", "challenge markup");
  // A plain refusal comes after the human checks, because those are often sent with status 403 too.
  if (page.status === 401) return no("login_required", "HTTP 401");
  if (page.status === 403 || page.status === 451) return no("access_denied", `HTTP ${page.status}`);
  if (/^access denied$/i.test(title)) return no("access_denied", "access denied page");
  if (/\/(login|signin|sign-in|account\/login)(\/|\?|$)/i.test(new URL(page.finalUrl).pathname)) return no("login_required", "redirected to sign in");
  return { blocked: false, reason: null, detail: "", retryAfterSeconds: retry };
}

/** The same test on what is on screen, so that waiting stops as soon as a store asks for a human check. */
export const looksLikeChallenge = (title: string, text: string) => CHALLENGE.some((re) => re.test(title) || (text.length < 1500 && re.test(text)));

export function parseRetryAfter(value: string | undefined, now = Date.now()): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Math.min(Number(value), 7 * 86400);
  const t = Date.parse(value);
  return Number.isFinite(t) ? Math.max(0, Math.min(Math.round((t - now) / 1000), 7 * 86400)) : null;
}
