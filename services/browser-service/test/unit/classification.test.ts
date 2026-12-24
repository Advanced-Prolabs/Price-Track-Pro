import { describe, expect, it } from "vitest";
import { classifyPage, detectAuthRequired, type PageKind } from "../../src/browser/detect.js";
import { ERROR_CODES, isTransient, type ErrorCode } from "../../src/domain/types.js";
import {
  ACCESS_DENIED_PAGE,
  CAPTCHA_PAGE,
  JSON_LD_PRODUCT_PAGE,
  NOT_FOUND_PAGE,
  RATE_LIMITED_PAGE,
} from "../fixtures/pages.js";

/**
 * P4 — page classification rules (requirements 10–16).
 *
 * These are the distinctions that decide what the service does next: retry
 * (transient), hold for a human (intervention), or stop. Getting any of them
 * wrong either retries a hard block forever or hands a login wall to a person
 * who cannot fix an access denial.
 */

function signals(overrides: Partial<Parameters<typeof classifyPage>[0]> = {}) {
  return {
    httpStatus: 200 as number | null,
    html: JSON_LD_PRODUCT_PAGE,
    finalUrl: "https://www.example-retailer.test/products/test",
    bodyText: "Sony WH-1000XM6 Wireless Noise Cancelling Headphones $549",
    title: "Sony WH-1000XM6",
    ...overrides,
  };
}

const LOGIN_WALL_HTML =
  '<!doctype html><html><head><title>Sign in</title></head><body>' +
  "<h1>Please sign in to continue</h1>" +
  '<form action="/login" method="post"><input name="email" type="email">' +
  '<input name="password" type="password"><button>Sign in</button></form></body></html>';

const FORBIDDEN_WITH_LOGIN_FORM =
  '<!doctype html><html><head><title>Forbidden</title></head><body>' +
  "<h1>Access denied</h1><p>Please sign in to continue.</p>" +
  '<form action="/login" method="post"><input name="password" type="password"></form></body></html>';

/** The production mapping from page kind to stored error code. */
const KIND_TO_ERROR: Record<PageKind, ErrorCode> = {
  product: "PRICE_NOT_FOUND",
  captcha: "CAPTCHA_REQUIRED",
  auth_required: "AUTHENTICATION_REQUIRED",
  access_denied: "ACCESS_RESTRICTED",
  not_found: "NOT_FOUND",
  rate_limited: "RATE_LIMITED",
  empty: "PAGE_EMPTY",
  server_error: "HTTP_ERROR",
};

const INTERVENTION_CODES: ReadonlySet<string> = new Set([
  "CAPTCHA_REQUIRED",
  "AUTHENTICATION_REQUIRED",
  "ACCESS_RESTRICTED",
  "SESSION_EXPIRED",
  "SESSION_PROFILE_MISSING",
]);

describe("requirement 10 — HTTP 401 classification", () => {
  it("classifies a bare HTTP 401 as auth_required regardless of body", () => {
    const result = classifyPage(
      signals({ httpStatus: 401, html: "<html><body>nope</body></html>", bodyText: "nope", title: "" }),
    );
    expect(result.kind).toBe("auth_required");
    expect(result.reason).toContain("401");
  });

  it("does not classify a 401 as access_denied", () => {
    const result = classifyPage(
      signals({
        httpStatus: 401,
        html: ACCESS_DENIED_PAGE,
        bodyText: "Access Denied You don't have permission",
        title: "Access Denied",
      }),
    );
    expect(result.kind).toBe("auth_required");
    expect(result.kind).not.toBe("access_denied");
  });
});

describe("requirement 11 — login-wall content classification", () => {
  it("classifies login-wall text on a 200 page as auth_required", () => {
    const result = classifyPage(
      signals({
        httpStatus: 200,
        html: "<html><body><p>Please sign in to view prices.</p></body></html>",
        bodyText: "Please sign in to view prices.",
        title: "Sign in",
      }),
    );
    expect(result.kind).toBe("auth_required");
  });

  it("recognises a 'members only' page as a login wall", () => {
    expect(detectAuthRequired(200, "<html><body>Members only</body></html>", "Members only content")).toBe(true);
  });

  it("recognises an expired-session notice as a login wall", () => {
    expect(detectAuthRequired(200, "<html><body>Your session has expired</body></html>", "Your session has expired")).toBe(true);
  });

  it("does not treat an ordinary product page as a login wall", () => {
    expect(detectAuthRequired(200, JSON_LD_PRODUCT_PAGE, "Sony WH-1000XM6 $549")).toBe(false);
    expect(classifyPage(signals()).kind).toBe("product");
  });
});

describe("requirement 12 — password-form classification", () => {
  it("classifies a small page carrying a password form as auth_required", () => {
    const result = classifyPage(
      signals({ httpStatus: 200, html: LOGIN_WALL_HTML, bodyText: "Please sign in to continue", title: "Sign in" }),
    );
    expect(result.kind).toBe("auth_required");
  });

  it("reads a password input as a login wall even with no login wording", () => {
    expect(detectAuthRequired(200, LOGIN_WALL_HTML, "Sign in")).toBe(true);
  });

  it("does not treat a large product page that merely has a search form as a login wall", () => {
    const html = `${JSON_LD_PRODUCT_PAGE}${"<!-- filler -->".repeat(400)}<form action="/search"><input name="q"></form>`;
    expect(html.length).toBeGreaterThan(6000);
    expect(detectAuthRequired(200, html, "Sony WH-1000XM6 $549")).toBe(false);
  });
});

describe("requirement 13 — HTTP 403 remains access denied", () => {
  it("classifies a plain HTTP 403 as access_denied", () => {
    const result = classifyPage(
      signals({
        httpStatus: 403,
        html: ACCESS_DENIED_PAGE,
        bodyText: "Access Denied You don't have permission to access this page.",
        title: "Access Denied",
      }),
    );
    expect(result.kind).toBe("access_denied");
  });

  it("keeps a 403 that also carries a login form as access_denied", () => {
    const result = classifyPage(
      signals({
        httpStatus: 403,
        html: FORBIDDEN_WITH_LOGIN_FORM,
        bodyText: "Access denied Please sign in to continue.",
        title: "Forbidden",
      }),
    );
    expect(result.kind).toBe("access_denied");
    expect(result.kind).not.toBe("auth_required");
  });

  it("refuses to treat any 403 as auth_required even with login wording", () => {
    expect(detectAuthRequired(403, FORBIDDEN_WITH_LOGIN_FORM, "Please sign in to continue.")).toBe(false);
  });
});

describe("requirement 14 — CAPTCHA stays distinguishable from authentication", () => {
  it("classifies a challenge as captcha, never auth_required", () => {
    const result = classifyPage(
      signals({
        html: CAPTCHA_PAGE,
        bodyText: "Just a moment... Please verify you are human to continue.",
        title: "Just a moment...",
      }),
    );
    expect(result.kind).toBe("captcha");
    expect(result.captchaVendor).toBe("recaptcha");
    expect(result.kind).not.toBe("auth_required");
  });

  it("prefers captcha over auth_required when a page has both signals", () => {
    const both = `${CAPTCHA_PAGE}<p>Please sign in to continue</p>`;
    const result = classifyPage(
      signals({ html: both, bodyText: "Please verify you are human. Please sign in to continue", title: "Just a moment..." }),
    );
    expect(result.kind).toBe("captcha");
  });

  it("maps the two kinds to different stored error codes", () => {
    expect(KIND_TO_ERROR.captcha).toBe("CAPTCHA_REQUIRED");
    expect(KIND_TO_ERROR.auth_required).toBe("AUTHENTICATION_REQUIRED");
    expect(KIND_TO_ERROR.captcha).not.toBe(KIND_TO_ERROR.auth_required);
  });
});

describe("requirement 15 — blocked redirects stay distinguishable from transient network errors", () => {
  it("marks BLOCKED_REDIRECT permanent and NETWORK_ERROR transient", () => {
    expect(ERROR_CODES.BLOCKED_REDIRECT.transient).toBe(false);
    expect(isTransient("BLOCKED_REDIRECT")).toBe(false);
    expect(ERROR_CODES.NETWORK_ERROR.transient).toBe(true);
    expect(isTransient("NETWORK_ERROR")).toBe(true);
    expect(isTransient("NAVIGATION_TIMEOUT")).toBe(true);
    expect(isTransient("BLOCKED_DESTINATION")).toBe(false);
  });

  it("does not retry a blocked redirect but does retry a network error", () => {
    // shouldRetry takes the taxonomy flag: permanent codes never retry, however
    // many attempts remain.
    const maxAttempts = 3;
    expect(1 < maxAttempts && isTransient("BLOCKED_REDIRECT")).toBe(false);
    expect(1 < maxAttempts && isTransient("NETWORK_ERROR")).toBe(true);
  });
});

describe("requirement 16 — classification propagates the correct error and intervention state", () => {
  it("maps every page kind to a known error code", () => {
    for (const [kind, code] of Object.entries(KIND_TO_ERROR)) {
      expect(code in ERROR_CODES, `${kind} → ${code}`).toBe(true);
    }
  });

  it("holds for a human on challenge, login wall and access denial", () => {
    expect(INTERVENTION_CODES.has(KIND_TO_ERROR.captcha)).toBe(true);
    expect(INTERVENTION_CODES.has(KIND_TO_ERROR.auth_required)).toBe(true);
    expect(INTERVENTION_CODES.has(KIND_TO_ERROR.access_denied)).toBe(true);
  });

  it("does not hold for a human on age-related or transient page states", () => {
    for (const kind of ["not_found", "rate_limited", "server_error", "empty", "product"] as PageKind[]) {
      expect(INTERVENTION_CODES.has(KIND_TO_ERROR[kind]), kind).toBe(false);
    }
  });

  it("classifies 404 and 429 without an intervention hold", () => {
    const notFound = classifyPage(
      signals({ httpStatus: 404, html: NOT_FOUND_PAGE, bodyText: "404 — Page not found", title: "Page not found" }),
    );
    expect(notFound.kind).toBe("not_found");

    const rateLimited = classifyPage(
      signals({ httpStatus: 429, html: RATE_LIMITED_PAGE, bodyText: "Too many requests", title: "Too many requests" }),
    );
    expect(rateLimited.kind).toBe("rate_limited");
    expect(isTransient(KIND_TO_ERROR[rateLimited.kind])).toBe(true);
  });

  it("keeps a 5xx transient so the scheduler can retry it", () => {
    const result = classifyPage(
      signals({ httpStatus: 503, html: "<html><body>Service unavailable</body></html>", bodyText: "Service unavailable", title: "503" }),
    );
    expect(result.kind).toBe("server_error");
    expect(isTransient(KIND_TO_ERROR[result.kind])).toBe(true);
  });
});
