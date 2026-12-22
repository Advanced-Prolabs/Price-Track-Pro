/**
 * Reads real product pages with the real price reader and reports what it found.
 *   pnpm measure:store https://www.store.com.au/product/a https://www.store.com.au/product/b
 * Uses our own bot name, keeps to the store's published rules, waits between pages (DELAY_SECONDS, 10 by default) and stops
 * at the first refusal. A "confirmed" price means that the page's own signals agree. Only a person can say it is right,
 * so save pictures with OUT=folder and compare them.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { unpackSnapshot } from "../apps/extractor/src/snapshot";
import { ExtractionService, type ExtractResponse, type SavedConfig } from "../apps/extractor/src/service";

const urls = process.argv.slice(2), delay = Math.max(5, Number(process.env.DELAY_SECONDS ?? 10)) * 1000, out = process.env.OUT; if (!urls.length) throw new Error("Give one or more product addresses.");
if (new Set(urls.map((u) => new URL(u).hostname)).size > 1) throw new Error("Measure one store at a time.");
const behind = process.env.HTTPS_PROXY, service = new ExtractionService({ contactUrl: process.env.CONTACT_URL ?? "https://price-track-pro-web.vercel.app/bot", sandbox: process.env.NO_SANDBOX !== "1", browserSlots: 1, ...(behind ? { upstream: new URL(behind), resolve: async () => ["203.0.114.10"] } : {}) });
const rows: object[] = []; let saved: SavedConfig | null = null; await service.start(); if (out) mkdirSync(out, { recursive: true });
try {
  for (const [i, url] of urls.entries()) {
    if (i) await new Promise((r) => setTimeout(r, delay));
    // The first page suggests how to read the store. The others test that suggestion, as the tracker does.
    const x: ExtractResponse = await service.extract({ url, mode: i ? (saved ? "test" : "check") : "discover", saved, order: ["page", "browser"], compare: true, keepSnapshot: !!out }), r = x.result, n = x.insight!;
    if (!i && n.proposal) { saved = { config: n.proposal.config, revision: 1, approved: false }; console.log("suggestion", JSON.stringify(n.proposal, null, 1)); }
    const row = { url: new URL(url).pathname, status: r.status, reason: r.reason, price: r.amountCents && r.amountCents / 100, was: r.originalCents && r.originalCents / 100, currency: r.currency, stock: r.stock, confidence: r.confidence.score, method: r.method, name: r.product.name, ms: r.durationMs, browserMs: n.browserMs, requests: n.requests, kb: Math.round(n.bytes / 1000), ready: n.readiness?.outcome, test: n.test?.passed ?? null, why: n.test?.reason, sources: r.confidence.signals.map((s) => s.source), memoryMb: service.stats().mb };
    rows.push(row); console.log(JSON.stringify(row)); if (out && n.snapshot) writeFileSync(`${out}/${i}.html`, unpackSnapshot(n.snapshot).html); if (r.status === "blocked") { console.log("The store refused. Stopping."); break; }
  }
} finally { await service.stop(); if (out) writeFileSync(`${out}/result.json`, JSON.stringify({ at: new Date().toISOString(), saved, rows }, null, 1)); }
