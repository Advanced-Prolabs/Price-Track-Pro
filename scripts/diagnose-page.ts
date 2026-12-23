/**
 * Looks inside one visit to a real product page, without a database, and explains it.
 *   pnpm diagnose:page https://www.store.com.au/product/a [visit.har]
 * One visit under our own bot name, within the store's published rules. VISIBLE=1 uses a visible window. A HAR file that
 * you saved from your own browser is compared with it. The file is only read, and nothing is sent anywhere.
 */
import { readFileSync } from "node:fs";
import { compareVisits, explainVisit, readHar } from "../packages/engine/src";
import { ExtractionService } from "../apps/extractor/src/service";

const [url, har] = process.argv.slice(2); if (!url) throw new Error("Give the address of one product page.");
const own = har ? readHar(readFileSync(har, "utf8")) : null, behind = process.env.HTTPS_PROXY;
const service = new ExtractionService({ contactUrl: process.env.CONTACT_URL ?? "https://price-track-pro-web.vercel.app/bot", sandbox: process.env.NO_SANDBOX !== "1", browserSlots: 1, ...(behind ? { upstream: new URL(behind), resolve: async () => ["203.0.114.10"] } : {}) });
await service.start();
try {
  const r = await service.diagnose({ url, visible: process.env.VISIBLE ? process.env.VISIBLE === "1" : null }), v = r.report;
  console.log(JSON.stringify({ outcome: v.outcome, reason: v.reason, http: v.httpStatus, price: r.result.amountCents && r.result.amountCents / 100, name: r.result.product.name, ms: v.ms, readiness: v.readiness, timing: v.timing, totals: v.totals, browser: v.traits }, null, 1));
  for (const f of explainVisit(v)) console.log(`\n${f.text}${f.next ? `\n  ${f.next}` : ""}`);
  console.log("\nProduct data", JSON.stringify(v.data, null, 1), "\nConsole", JSON.stringify(v.console.slice(0, 20), null, 1), "\nData requests to the store");
  for (const q of v.requests.filter((x) => x.own && ["fetch", "xhr"].includes(x.type))) console.log(` ${q.method} ${q.host}${q.path} ${q.keys.join(",")} ${q.failed ?? q.status}`);
  console.log("\nSuggested rules", JSON.stringify(r.rules, null, 1)); if (own) console.log("\nCompared with your browser", JSON.stringify(compareVisits(v, own), null, 1));
} finally { await service.stop(); }
