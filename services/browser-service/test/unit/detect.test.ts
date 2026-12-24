import { describe, expect, it } from "vitest";
import { classifyPage } from "../../src/browser/detect.js";
import {
  ACCESS_DENIED_PAGE,
  CAPTCHA_PAGE,
  EMPTY_SHELL_PAGE,
  JSON_LD_PRODUCT_PAGE,
  NOT_FOUND_PAGE,
  RATE_LIMITED_PAGE,
} from "../fixtures/pages.js";

function signals(overrides: Partial<Parameters<typeof classifyPage>[0]> = {}) {
  return {
    httpStatus: 200,
    html: JSON_LD_PRODUCT_PAGE,
    finalUrl: "https://www.jbhifi.com.au/products/test",
    bodyText: "Sony WH-1000XM6 Wireless Noise Cancelling Headphones $549",
    title: "Sony WH-1000XM6 | JB Hi-Fi",
    ...overrides,
  };
}

describe("classifyPage", () => {
  it("classifies a normal product page as product", () => {
    const result = classifyPage(signals());
    expect(result.kind).toBe("product");
  });

  it("classifies a reCAPTCHA challenge as captcha", () => {
    const result = classifyPage(
      signals({
        html: CAPTCHA_PAGE,
        bodyText: "Just a moment... Please verify you are human to continue.",
        title: "Just a moment...",
      }),
    );
    expect(result.kind).toBe("captcha");
    expect(result.captchaVendor).toBe("recaptcha");
  });

  it("classifies an HTTP 403 access-denied page", () => {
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

  it("classifies a 404 page as not_found", () => {
    const result = classifyPage(
      signals({ httpStatus: 404, html: NOT_FOUND_PAGE, bodyText: "404 — Page not found", title: "Page not found" }),
    );
    expect(result.kind).toBe("not_found");
  });

  it("classifies a 429 page as rate_limited", () => {
    const result = classifyPage(
      signals({ httpStatus: 429, html: RATE_LIMITED_PAGE, bodyText: "Too many requests", title: "Too many requests" }),
    );
    expect(result.kind).toBe("rate_limited");
  });

  it("classifies an empty shell as empty", () => {
    const result = classifyPage(
      signals({ html: EMPTY_SHELL_PAGE, bodyText: "Enable JavaScript", title: "Loading..." }),
    );
    expect(result.kind).toBe("empty");
  });

  it("classifies a 5xx server error as server_error", () => {
    const result = classifyPage(
      signals({
        httpStatus: 503,
        html: "<html><body><h1>Service unavailable</h1></body></html>",
        bodyText: "Service unavailable",
        title: "503",
      }),
    );
    expect(result.kind).toBe("server_error");
  });

  it("never classifies a CAPTCHA page as a product even if it contains the word price", () => {
    const result = classifyPage(
      signals({
        html: CAPTCHA_PAGE + "<!-- price $999 -->",
        bodyText: "Just a moment... verify you are human. price $999",
      }),
    );
    expect(result.kind).not.toBe("product");
  });
});
