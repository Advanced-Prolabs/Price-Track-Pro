import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { taskSignatureHeader, verifyTaskSignature, type TaskResult } from "@ptp/engine";
import { ExtractionService } from "../src/service";
import { TASK_PATH, createTaskServer } from "../src/tasks";

/**
 * The task endpoint of the isolated reader, driven the way the tracker drives it.
 *
 * The first half uses the real ExtractionService, the real browser and a real HTTPS page: nothing is stood in for.
 * The second half uses a stand-in service, because those cases are about the endpoint's own rules — the signature,
 * the clock, the size limit and the address check — before any page is opened at all.
 */

const SECRET = "task-secret-for-tests-0123456789", NAME = "Acme Lamp LX700", PRICE = "249.00";
const now = () => Math.floor(Date.now() / 1000);
const temp = mkdtempSync(path.join(os.tmpdir(), "ptp-task-"));

let shop: https.Server, host: string, hits: Map<string, number>;
let service: ExtractionService, server: import("node:http").Server, at: string;
let callbackHits = 0, callback: import("node:http").Server;

beforeAll(async () => {
  const key = path.join(temp, "shop.key"), cert = path.join(temp, "shop.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert,
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  // The page's certificate is trusted for this run only, by the plain reader and by the browser alike.
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), readFileSync(cert, "utf8")]);

  hits = new Map();
  const ld = `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: NAME, offers: { "@type": "Offer", price: PRICE, priceCurrency: "AUD", availability: "InStock" } })}</script>`;
  // The price is put on the page by its own script, as a shop's does, so the reading has to come from the browser.
  const page = `<html lang="en-AU"><head><title>Acme Lamp</title>${ld}</head><body><main><h1>${NAME}</h1><div id="p"></div>` +
    `<script>setTimeout(()=>{document.getElementById('p').innerHTML='<s>$299</s> <span class="sale-price" style="font-size:32px">$249</span><button>Add to cart</button>'},150)</script></main></body></html>`;
  shop = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (q, r) => {
    hits.set(q.url!, (hits.get(q.url!) ?? 0) + 1);
    if (q.url === "/robots.txt") { r.writeHead(200, { "content-type": "text/plain" }); return void r.end("User-agent: *\nDisallow: /private/"); }
    if (q.url === "/products/lamp") { r.writeHead(200, { "content-type": "text/html" }); return void r.end(page); }
    r.writeHead(404, { "content-type": "text/html" }); r.end("<html><title>Not found</title></html>");
  }).listen(0, "127.0.0.1");
  await new Promise((r) => shop.once("listening", r));
  host = `127.0.0.1:${(shop.address() as AddressInfo).port}`;

  // A plain listener that must never be called: a task may not name where an answer goes.
  callback = (await import("node:http")).createServer((_, r) => { callbackHits++; r.end("secret"); }).listen(0, "127.0.0.1");
  await new Promise((r) => callback.once("listening", r));

  service = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([host]), sandbox: false, browserSlots: 2, waitUnitMs: 20, browser: { extraArgs: ["--ignore-certificate-errors"] } });
  await service.start();
  server = createTaskServer(service, { secret: SECRET, timeoutMs: 30_000 });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise((r) => server?.close(r)); await service?.stop(); shop?.closeAllConnections(); shop?.close(); callback?.close(); });

/** Sends a task the way the tracker does: signed over the exact bytes of the body. */
async function send(body: object | string, o: { secret?: string; t?: number; signature?: string | null; headers?: Record<string, string> } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body), t = o.t ?? now();
  const headers: Record<string, string> = { "content-type": "application/json" };
  const sig = o.signature === null ? null : o.signature ?? taskSignatureHeader(o.secret ?? SECRET, t, raw);
  if (sig) headers["x-extractor-signature"] = sig;
  const r = await fetch(`${at}${TASK_PATH}`, { method: "POST", headers, body: raw, ...(o.headers ?? {}) });
  const text = await r.text();
  return { status: r.status, text, json: (() => { try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; } })() };
}
const task = (x: object = {}) => ({ taskId: crypto.randomUUID(), requestId: crypto.randomUUID(), url: `https://${host}/products/lamp`, variantKey: null, saved: null, order: ["page", "browser"], publicData: null, currentCents: null, patient: false, allowBrowser: true, ...x });

describe("the task endpoint, with the real reader and browser", () => {
  it("looks at the page in a real browser and answers with the price it shows", async () => {
    const t = task(), r = await send(t), a = r.json as unknown as TaskResult;
    expect(r.status, r.text).toBe(200);
    expect(a).toMatchObject({ taskId: t.taskId, requestId: t.requestId, outcome: "confirmed", failure: null });
    // The price is on the page only after its script has run, so it was read by the browser, not from the source.
    expect(a.result.amountCents).toBe(24900);
    expect(a.result.originalCents).toBe(29900);
    expect(a.result.currency).toBe("AUD");
    expect(a.result.method).toBe("browser");
    expect(a.channel).toBe("browser");
    expect(a.sourceUrl).toBe(`https://${host}/products/lamp`);
    expect(Math.abs(Date.parse(a.observedAt) - Date.now())).toBeLessThan(60_000);
    expect(a.browserMs).toBeGreaterThan(0);
    expect(hits.get("/products/lamp")).toBeGreaterThan(0);
  });

  it("answers a repeated task id from memory, without visiting the page again", async () => {
    const t = task(), first = await send(t), seen = hits.get("/products/lamp") ?? 0;
    const again = await send(t);
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(hits.get("/products/lamp")).toBe(seen);
  });

  it("ignores a callback address placed in the task and never calls it", async () => {
    const c = `http://127.0.0.1:${(callback.address() as AddressInfo).port}/collect`;
    const t = task({ callbackUrl: c, webhook: c, resultUrl: c });
    const r = await send(t);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ outcome: "confirmed" });
    expect(callbackHits).toBe(0);
  });

  it("refuses a page that is not a public address", async () => {
    const r = await send(task({ url: "http://169.254.169.254/latest/meta-data/" }));
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ outcome: "failed" });
    expect((r.json as unknown as TaskResult).result.amountCents).toBeNull();
    expect(callbackHits).toBe(0);
  });
});

describe("the task endpoint's own rules", () => {
  const stub = (o: { ms?: number } = {}) => ({
    calls: 0,
    async extract() {
      this.calls++;
      if (o.ms) await new Promise((r) => setTimeout(r, o.ms));
      return {
        result: { status: "confirmed" as const, amountCents: 12345, currency: "AUD" as const, finalUrl: "https://shop.example/products/x", reason: null, method: "static" as const, originalCents: null, stock: "in_stock" as const, confidence: { score: 90 }, selectors: { tried: 0, matched: 0 } },
        httpStatus: 200, retryAfterSeconds: null, insight: { browserMs: 0, channel: "page" },
      };
    },
  });
  const withStub = async (o: { ms?: number; timeoutMs?: number; maxBytes?: number } = {}) => {
    const s = stub(o), srv = createTaskServer(s as never, { secret: SECRET, timeoutMs: o.timeoutMs ?? 5_000, maxBytes: o.maxBytes });
    srv.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const post = async (body: object | string, o2: { secret?: string; t?: number; headers?: Record<string, string> } = {}) => {
      const raw = typeof body === "string" ? body : JSON.stringify(body), t = o2.t ?? now();
      const r = await fetch(`${base}${TASK_PATH}`, { method: "POST", headers: { "content-type": "application/json", "x-extractor-signature": taskSignatureHeader(o2.secret ?? SECRET, t, raw), ...o2.headers }, body: raw });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    return { s, post, close: () => new Promise<void>((r) => srv.close(() => r())) };
  };

  it("will not act on a task without a good signature, a recent time and a sane body", async () => {
    const h = await withStub(); const t = task();
    expect(await h.post(t, { secret: "0".repeat(40) })).toMatchObject({ status: 401, json: { error: "unauthorised", reason: "signature_mismatch" } });
    expect(await h.post(t, { t: now() - 400 })).toMatchObject({ status: 401, json: { reason: "clock_or_replay" } });
    expect(await h.post(t, { headers: { "x-extractor-signature": "" } })).toMatchObject({ status: 401, json: { reason: "signature_missing" } });
    expect(await h.post("{")).toMatchObject({ status: 400, json: { error: "bad_json" } });
    expect(await h.post({ taskId: "not-a-uuid", requestId: crypto.randomUUID(), url: `https://${host}/products/lamp` })).toMatchObject({ status: 400, json: { error: "bad_request" } });
    expect(await h.post({ ...t, url: "x".repeat(2100) })).toMatchObject({ status: 400, json: { error: "bad_request" } });
    expect(h.s.calls).toBe(0);
    await h.close();
  });

  it("refuses a body bigger than the limit, and answers a task that takes too long", async () => {
    const small = await withStub({ maxBytes: 100 });
    expect(await small.post(task())).toMatchObject({ status: 413, json: { error: "too_large" } });
    await small.close();
    const slow = await withStub({ ms: 400, timeoutMs: 80 });
    const r = await slow.post(task());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ error: "timeout" });
    await slow.close();
  });

  it("keeps a bad signature and a bad body away from the reader, and the path itself fixed", async () => {
    const h = await withStub();
    const wrongPath = await fetch(`${at}/v1/something`, { method: "POST", body: "{}" });
    expect(wrongPath.status).toBe(404);
    const ok = await h.post(task());
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ outcome: "confirmed" });
    await h.close();
  });

  it("runs the same task id once even when two copies arrive at once", async () => {
    const h = await withStub({ ms: 120 }), t = task();
    const [a, b] = await Promise.all([h.post(t), h.post(t)]);
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    expect(h.s.calls).toBe(1);
    await h.close();
  });
});

describe("the task signature", () => {
  it("covers the exact body and the time it was sent", () => {
    const body = JSON.stringify({ a: 1 }), t = 1_700_000_000;
    expect(verifyTaskSignature(SECRET, taskSignatureHeader(SECRET, t, body), body, t)).toEqual({ ok: true });
    expect(verifyTaskSignature(SECRET, taskSignatureHeader(SECRET, t, body), JSON.stringify({ a: 2 }), t)).toEqual({ ok: false, reason: "signature_mismatch" });
    expect(verifyTaskSignature(SECRET, taskSignatureHeader(SECRET, t, body), body, t + 301)).toEqual({ ok: false, reason: "clock_or_replay" });
    expect(verifyTaskSignature(SECRET, undefined, body, t)).toEqual({ ok: false, reason: "signature_missing" });
  });
});
