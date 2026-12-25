import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { taskSignatureHeader } from "../../packages/engine/src/index";
import { ExtractionService } from "../../apps/extractor/src/service";
import { createTaskServer } from "../../apps/extractor/src/tasks";
import { runAnalyst, type AnalystOptions } from "../../apps/worker/src/analyst";
import { claim, db, one, request, row, store } from "./harness";
import { startReceiver, type Receiver } from "./receiver";

/**
 * The whole path, with nothing stood in for except the shop itself:
 * database queue -> worker (runAnalyst) -> signed task -> real reader and real Chromium -> worker checks the answer
 * -> signed message -> the website's real /api/webhooks/prices/[id] route -> supplier_event() -> the saved price.
 */
const SECRET = "analyst-task-secret-0123456789abcd", PRICE = "249.00";
let shop: https.Server, host: string, shopHits = 0, service: ExtractionService, reader: http.Server, receiver: Receiver, base: Omit<AnalystOptions, "appUrl">;
let page = "ok";

beforeAll(async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ptp-analyst-")), key = path.join(dir, "k"), cert = path.join(dir, "c");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  tls.setDefaultCACertificates([...tls.getCACertificates("default"), readFileSync(cert, "utf8")]);
  const ld = `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: "Acme Lamp", offers: { "@type": "Offer", price: PRICE, priceCurrency: "AUD", availability: "InStock" } })}</script>`;
  const good = `<html lang="en-AU"><head><title>Acme Lamp</title>${ld}</head><body><main><h1>Acme Lamp</h1><div id="p"></div><script>setTimeout(()=>{document.getElementById('p').innerHTML='<span class="sale-price" style="font-size:32px">$249</span><button>Add to cart</button>'},100)</script></main></body></html>`;
  shop = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (q, r) => {
    if (q.url === "/robots.txt") { r.writeHead(200, { "content-type": "text/plain" }); return void r.end("User-agent: *\nAllow: /"); }
    if (q.url?.startsWith("/products/")) { shopHits++; r.writeHead(200, { "content-type": "text/html" }); return void r.end(page === "ok" ? good : "<html><title>Gone</title><body>No price here</body></html>"); }
    r.writeHead(404); r.end();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => shop.once("listening", r));
  host = `127.0.0.1:${(shop.address() as AddressInfo).port}`;
  service = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([host]), sandbox: false, browserSlots: 2, waitUnitMs: 20, browser: { extraArgs: ["--ignore-certificate-errors"] } });
  await service.start();
  reader = createTaskServer(service, { secret: SECRET, timeoutMs: 60_000 }); reader.listen(0, "127.0.0.1"); await new Promise((r) => reader.once("listening", r));
  receiver = await startReceiver();
  base = { id: "worker-a", taskUrl: `http://127.0.0.1:${(reader.address() as AddressInfo).port}`, secret: SECRET, jitter: () => 0, timeoutMs: 60_000, leaseSeconds: 120 };
});
afterAll(async () => { await receiver?.close(); await new Promise((r) => reader?.close(r)); await service?.stop(); shop?.closeAllConnections(); shop?.close(); await db.end(); });
beforeEach(async () => { await db.query(`delete from price_requests`); page = "ok"; receiver.received.length = 0; });

const run = (o: Partial<AnalystOptions> = {}) => runAnalyst(db, { ...base, appUrl: receiver.url, ...o });
const shopPage = () => store({ url: `https://${host}/products/lamp-${Math.random().toString(36).slice(2)}` });
const price = async (listing: string) => one(`select current_cents, last_status from product_listings where id = $1`, listing);
const events = async (supplier: string) => (await db.query(`select event_id, result, reason, cents, times from supplier_events where supplier_id = $1`, [supplier])).rows;

describe("a request goes from the queue to a saved price", () => {
  it("11. reads the price in a real browser, delivers it through the website's route, and saves it once", async () => {
    const s = await shopPage(), r = await request(s.listing);
    expect(await run()).toEqual({ claimed: 1, completed: 1, retried: 0, failed: 0 });
    expect(receiver.received).toHaveLength(1);
    expect(receiver.received[0]).toMatchObject({ supplierId: s.supplier!.id, status: 200 });
    expect(JSON.parse(receiver.received[0]!.body)).toEqual({ result: "accepted" });
    expect(await row(r.id)).toMatchObject({ status: "completed", outcome: "confirmed", delivery_ack: "accepted", lease_owner: null, event_id: `analyst_${r.id}` });
    expect((await row(r.id)).acked_at).not.toBeNull();
    expect(await events(s.supplier!.id)).toEqual([{ event_id: `analyst_${r.id}`, result: "accepted", reason: null, cents: 24900, times: 1 }]);
    // The persisted price: the supplier's item is stored, and the page is made due so the ordinary job pipeline records it.
    expect((await one(`select (item ->> 'cents')::int as cents from source_items where key = $1`, s.listing)).cents).toBe(24900);
    expect((await one(`select next_check_at <= now() as due from product_listings where id = $1`, s.listing)).due).toBe(true);
  });

  it("12. is idempotent: a repeated delivery is counted once, and the page is not opened again", async () => {
    const s = await shopPage(), r = await request(s.listing); await run();
    const looked = shopHits, sent = (await row(r.id)).delivery as { eventId: string };
    expect(sent.eventId).toBe(`analyst_${r.id}`);
    // The same message arrives again (a retry whose answer was lost).
    await db.query(`update price_requests set status = 'retry_scheduled', next_attempt_at = now(), acked_at = null, completed_at = null where id = $1`, [r.id]);
    expect(await run()).toMatchObject({ claimed: 1, completed: 1 });
    expect(receiver.received.map((x) => JSON.parse(x.body))).toEqual([{ result: "accepted" }, { result: "accepted", duplicate: true }]);
    expect(await events(s.supplier!.id)).toMatchObject([{ cents: 24900, times: 2 }]);
    expect(shopHits).toBe(looked);                                   // delivered, not looked at again
    expect((await row(r.id)).attempts).toBe(1);
    expect((await one(`select count(*)::int as n from source_items where key = $1`, s.listing)).n).toBe(1);
  });

  it("13. a worker that stops after reading loses nothing: the next worker delivers without a second visit", async () => {
    const s = await shopPage(), r = await request(s.listing);
    // The first worker reads the page and writes the message down, then the receiver is down when it tries to send it.
    const down = await run({ id: "worker-a", appUrl: "http://127.0.0.1:1", timeoutMs: 5_000 });
    expect(down).toMatchObject({ claimed: 1, retried: 1 });
    expect(await row(r.id)).toMatchObject({ status: "retry_scheduled", outcome: "confirmed", error_code: "delivery_failed" });
    expect((await row(r.id)).delivery).not.toBeNull();
    const looked = shopHits;
    await db.query(`update price_requests set next_attempt_at = now() where id = $1`, [r.id]);
    expect(await run({ id: "worker-b" })).toMatchObject({ claimed: 1, completed: 1 });
    expect(shopHits).toBe(looked);
    expect(await row(r.id)).toMatchObject({ status: "completed", delivery_ack: "accepted" });
    expect((await events(s.supplier!.id))[0]).toMatchObject({ cents: 24900, times: 1 });
  });

  it("14. a page with no price is retried later, then given up on, and nothing is saved as a price", async () => {
    const s = await shopPage(), r = await request(s.listing); page = "none";
    await db.query(`update price_requests set max_attempts = 2 where id = $1`, [r.id]);
    expect(await run()).toMatchObject({ claimed: 1, retried: 1 });
    expect(await row(r.id)).toMatchObject({ status: "retry_scheduled", outcome: "failed" });
    await db.query(`update price_requests set next_attempt_at = now() where id = $1`, [r.id]);
    await run();
    expect(await row(r.id)).toMatchObject({ status: "failed", attempts: 2 });
    expect((await one(`select count(*)::int as n from source_items where key = $1`, s.listing)).n).toBe(0);
    expect((await price(s.listing)).current_cents).toBeNull();
  });

  it("15. refuses a signature that is not the supplier's, and a store that says no is never visited", async () => {
    const s = await shopPage(), r = await request(s.listing); const looked = shopHits;
    await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.retailer]);
    expect(await run()).toMatchObject({ claimed: 0 });
    expect(shopHits).toBe(looked); expect(receiver.received).toHaveLength(0);
    // Wrong key at the receiver: the route, not the worker, refuses.
    const t = Math.floor(Date.now() / 1000), body = JSON.stringify({ eventType: "price.monitor.result", eventId: "x1", productId: s.listing, status: "success", price: 1, currency: "AUD", observedAt: new Date().toISOString(), sourceUrl: s.url });
    const bad = await fetch(`${receiver.url}/api/webhooks/prices/${s.supplier!.id}`, { method: "POST", body, headers: { "x-pricetrack-signature": taskSignatureHeader("not-the-key", t, body) } });
    expect(bad.status).toBe(401);
    expect(r.id).toBeTruthy();
    expect((await claim("w")).length).toBe(0);
  });
});
