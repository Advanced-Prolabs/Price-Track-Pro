import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import {
  ACCESS_DENIED_PAGE,
  AGGREGATE_OFFER_PAGE,
  AMBIGUOUS_PRICES_PAGE,
  AU_DOLLAR_FORMATS_PAGE,
  BLOCKED_SUBRESOURCE_PAGE,
  CAPTCHA_PAGE,
  DELIVERY_AND_INSTALLMENT_ONLY_PAGE,
  DUPLICATED_JSON_LD_PAGE,
  EMPTY_SHELL_PAGE,
  JSON_LD_PRODUCT_PAGE,
  JS_RENDER_TIMEOUT_PAGE,
  JS_RENDERED_PAGE,
  MALFORMED_JSON_LD_PAGE,
  MICRODATA_PAGE,
  MISSING_PRICE_PAGE,
  NOT_FOUND_PAGE,
  OUT_OF_STOCK_PAGE,
  RATE_LIMITED_PAGE,
  RRP_AND_SALE_PAGE,
  SELECTOR_ONLY_PAGE,
  THOUSANDS_AND_DISCOUNT_PAGE,
  US_DOLLAR_FORMAT_PAGE,
  USD_PAGE,
} from "../fixtures/pages.js";

/**
 * In-process HTTP fixture server.
 *
 * Stands in for a retailer: it serves known pages at stable paths, so the real
 * Chromium engine can be exercised without touching the internet. It also acts
 * as the simulated Price Track webhook receiver, with switchable failure modes.
 */

export interface FixtureServer {
  url: string;
  port: number;
  host: string;
  /** Path of the fixture page for a given scenario. */
  page(path: string): string;
  /** Requests received by the webhook receiver. */
  delivered: Array<{ headers: Record<string, string | string[] | undefined>; body: string; receivedAt: number }>;
  /**
   * How many requests each path has received. Lets a test prove the service did
   * not hammer a challenge or login page: a page that must not be retried shows
   * exactly one hit.
   */
  hits: Record<string, number>;
  /** Set how the webhook receiver should respond next. */
  setWebhookResponse(status: number, body?: string): void;
  /** Make the webhook receiver fail with the given status for the next N requests. */
  failWebhookNext(status: number, times: number): void;
  /** Reset receiver state and captured deliveries. */
  reset(): void;
  /** Wait until at least `count` deliveries have been received. */
  waitForDeliveries(count: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

const PAGES: Record<string, { status: number; body: string; contentType?: string; headers?: Record<string, string> }> = {
  "/product/json-ld": { status: 200, body: JSON_LD_PRODUCT_PAGE },
  "/product/rrp-sale": { status: 200, body: RRP_AND_SALE_PAGE },
  "/product/ambiguous": { status: 200, body: AMBIGUOUS_PRICES_PAGE },
  "/product/selector-only": { status: 200, body: SELECTOR_ONLY_PAGE },
  "/product/microdata": { status: 200, body: MICRODATA_PAGE },
  "/product/aggregate": { status: 200, body: AGGREGATE_OFFER_PAGE },
  "/product/usd": { status: 200, body: USD_PAGE },
  "/product/js-rendered": { status: 200, body: JS_RENDERED_PAGE },
  "/product/empty": { status: 200, body: EMPTY_SHELL_PAGE },
  "/product/captcha": { status: 200, body: CAPTCHA_PAGE },
  "/product/access-denied": { status: 403, body: ACCESS_DENIED_PAGE },
  // A login wall (HTTP 401): the store is asking for credentials, not refusing access.
  "/product/auth-required": {
    status: 401,
    body:
      '<!doctype html><html><head><title>Sign in</title></head><body>' +
      '<h1>Please sign in to continue</h1>' +
      '<form action="/login" method="post"><input name="email" type="email">' +
      '<input name="password" type="password"><button>Sign in</button></form>' +
      '</body></html>',
  },
  // A hard 403 that also carries a login form: 403 must still classify as access_denied.
  "/product/forbidden-with-login": {
    status: 403,
    body:
      '<!doctype html><html><head><title>Forbidden</title></head><body>' +
      '<h1>Access denied</h1><p>Please sign in to continue.</p>' +
      '<form action="/login" method="post"><input name="password" type="password"></form>' +
      '</body></html>',
  },
  // A bot challenge with no external script: fully local and deterministic, so
  // the CAPTCHA scenario never reaches for the internet.
  "/product/local-captcha": {
    status: 200,
    body:
      '<!doctype html><html><head><title>Check</title></head><body>' +
      "<h1>Are you a robot?</h1><p>Please complete the security check to continue.</p>" +
      "</body></html>",
  },
  // A login wall served with 200: the store asks for credentials in prose.
  "/product/login-wall": {
    status: 200,
    body:
      '<!doctype html><html><head><title>Sign in</title></head><body>' +
      "<h1>Please sign in to view prices</h1>" +
      '<form action="/login" method="post"><input name="email" type="email">' +
      '<input name="password" type="password"></form></body></html>',
  },
  // A page whose only signal is a password field: no login wording at all.
  "/product/password-form": {
    status: 200,
    body:
      '<!doctype html><html><head><title>Account</title></head><body>' +
      "<h1>Account</h1><form action=\"/login\" method=\"post\">" +
      '<input name="password" type="password"></form></body></html>',
  },
  "/product/not-found": { status: 404, body: NOT_FOUND_PAGE },
  "/product/rate-limited": { status: 429, body: RATE_LIMITED_PAGE },
  // Rate limited, with an explicit Retry-After the executor must honour.
  "/product/rate-limited-retry-after": {
    status: 429,
    body: RATE_LIMITED_PAGE,
    headers: { "retry-after": "120" },
  },
  "/product/server-error": { status: 503, body: "<html><body><h1>Service unavailable</h1></body></html>" },
  "/product/out-of-stock": { status: 200, body: OUT_OF_STOCK_PAGE },
  "/product/delivery-only": { status: 200, body: DELIVERY_AND_INSTALLMENT_ONLY_PAGE },
  "/product/missing-price": { status: 200, body: MISSING_PRICE_PAGE },
  "/product/thousands": { status: 200, body: THOUSANDS_AND_DISCOUNT_PAGE },
  "/product/malformed-json-ld": { status: 200, body: MALFORMED_JSON_LD_PAGE },
  "/product/au-dollars": { status: 200, body: AU_DOLLAR_FORMATS_PAGE },
  "/product/us-dollars": { status: 200, body: US_DOLLAR_FORMAT_PAGE },
  "/product/duplicated-json-ld": { status: 200, body: DUPLICATED_JSON_LD_PAGE },
  "/product/js-render-timeout": { status: 200, body: JS_RENDER_TIMEOUT_PAGE },
  "/product/blocked-subresource": { status: 200, body: BLOCKED_SUBRESOURCE_PAGE },
};

export async function startFixtureServer(): Promise<FixtureServer> {
  let webhookStatus = 200;
  let webhookBody = JSON.stringify({ received: true });
  let failNextStatus = 0;
  let failNextCount = 0;
  let delivered: FixtureServer["delivered"] = [];
  let hits: Record<string, number> = {};

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    hits[path] = (hits[path] ?? 0) + 1;

    // ---- simulated Price Track webhook receiver ------------------------------
    if (req.method === "POST" && path === "/webhooks/price-track") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (failNextCount > 0 && failNextStatus > 0) {
          failNextCount -= 1;
          res.writeHead(failNextStatus, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "simulated receiver failure" }));
          return;
        }
        delivered.push({ headers: req.headers, body, receivedAt: Date.now() });
        res.writeHead(webhookStatus, { "content-type": "application/json" });
        res.end(webhookBody);
      });
      return;
    }

    // ---- redirects ----------------------------------------------------------
    if (path === "/redirect/to-json-ld") {
      res.writeHead(302, { location: "/product/json-ld" });
      res.end();
      return;
    }
    if (path === "/redirect/to-blocked") {
      // Points at the cloud metadata address: the engine must refuse to follow.
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (path === "/redirect/loop") {
      res.writeHead(302, { location: "/redirect/loop" });
      res.end();
      return;
    }
    if (path === "/redirect/chain") {
      const target = url.searchParams.get("to") ?? "/product/json-ld";
      res.writeHead(302, { location: target });
      res.end();
      return;
    }

    // ---- a page that never finishes responding (navigation timeout) -------
    if (path === "/product/never-responds") {
      // Headers are sent so the request is accepted, but the body never ends: the
      // browser's navigation timeout must fire and the engine must report it.
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.write("<!doctype html><html><body><main><h1>Never finishes</h1>");
      return;
    }

    // ---- network interruption fixtures -------------------------------------
    // The peer accepts the connection and then drops it: no response line is
    // ever sent, so Chromium reports a connection-level net:: error.
    if (path === "/product/connection-reset") {
      req.socket.destroy();
      return;
    }
    // A response that starts and then dies mid-body, with a Content-Length that
    // is never satisfied. The counterparty is reachable and polite; the
    // transfer is still a network failure, not a slow page.
    if (path === "/product/interrupted-response") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": "5000" });
      res.write("<!doctype html><html><body><main><h1>Partial response</h1>");
      req.socket.destroy();
      return;
    }

    // ---- fixture pages ------------------------------------------------------
    const page = PAGES[path];
    if (page) {
      res.writeHead(page.status, {
        "content-type": "text/html; charset=utf-8",
        ...(page.headers ?? {}),
      });
      res.end(page.body);
      return;
    }

    res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
    res.end(NOT_FOUND_PAGE);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  const host = "127.0.0.1";
  const port = address.port;

  return {
    url: `http://${host}:${port}`,
    port,
    host,
    page: (path: string) => `http://${host}:${port}${path}`,
    get delivered() {
      return delivered;
    },
    get hits() {
      return hits;
    },
    setWebhookResponse(status: number, body = JSON.stringify({ received: true })) {
      webhookStatus = status;
      webhookBody = body;
    },
    failWebhookNext(status: number, times: number) {
      failNextStatus = status;
      failNextCount = times;
    },
    reset() {
      delivered = [];
      hits = {};
      webhookStatus = 200;
      webhookBody = JSON.stringify({ received: true });
      failNextStatus = 0;
      failNextCount = 0;
    },
    async waitForDeliveries(count: number, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (delivered.length < count) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${count} webhook deliveries (received ${delivered.length})`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    async close() {
      // Close idle/keep-alive sockets too, so a fixture page that never responds
      // cannot hold the test process open.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Verifies an inbound signature the way the integration guide tells Price Track
 * to: H(t, body) === v1 for any signature in the header.
 */
export function verifyInboundSignature(header: string | string[] | undefined, rawBody: string, secret: string): boolean {
  if (typeof header !== "string") return false;
  const parts = header.split(",");
  let timestamp: string | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const [key, value] = part.split("=", 2);
    if (key?.trim() === "t" && value) timestamp = value.trim();
    else if (key?.trim() === "v1" && value) signatures.push(value.trim());
  }
  if (timestamp === null) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return signatures.includes(expected);
}
