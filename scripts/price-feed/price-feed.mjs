#!/usr/bin/env node
// Tries a price supplier's connection to Price Track Pro. Needs Node 18 or later and nothing else.
//   PRICE_FEED_URL  the address you were given    PRICE_FEED_KEY  the key you were given
//   PRICE_FEED_STAFF  a staff reference such as S-12, for a connection whose prices staff enter
//   node price-feed.mjs test                          is the address, key and clock right?
//   node price-feed.mjs practice                      sends a made-up price that is checked and never recorded
//   node price-feed.mjs products                      the products to send prices for
//   node price-feed.mjs send <productId> <price>      sends a price you have really seen for a listed product
import { createHmac, randomUUID } from "node:crypto";

const { PRICE_FEED_URL: url, PRICE_FEED_KEY: key, PRICE_FEED_STAFF: staff } = process.env, [cmd, productId, price] = process.argv.slice(2);
if (!url || !key) stop("Set PRICE_FEED_URL and PRICE_FEED_KEY first.");

async function call(method, body = "") {
  const t = Math.floor(Date.now() / 1000), v1 = createHmac("sha256", key.trim()).update(`${t}.${body}`).digest("hex");
  const r = await fetch(url.trim(), { method, headers: { "content-type": "application/json", "x-pricetrack-signature": `t=${t},v1=${v1}` }, ...(method === "POST" ? { body } : {}) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { stop(`HTTP ${r.status}, and the answer isn't from the price address. Check PRICE_FEED_URL.`); }
  return { status: r.status, data };
}
const show = ({ status, data }) => { console.log(`HTTP ${status}`); console.log(JSON.stringify(data, null, 2)); if (status >= 300) process.exitCode = 1; };
const event = (x) => JSON.stringify({ eventId: `manual_${randomUUID()}`, eventType: "price.monitor.result", status: "success", currency: "AUD", confidence: 1, observedAt: new Date().toISOString(), ...(staff ? { extractionMethod: "manual", enteredBy: staff } : {}), ...x });
function stop(why) { console.error(why); process.exit(1); }

if (cmd === "test") show(await call("POST", JSON.stringify({ eventType: "connection.test" })));
else if (cmd === "practice") show(await call("POST", event({ productId: "practice", price: 123.45 })));
else if (cmd === "products") show(await call("GET"));
else if (cmd === "send") {
  if (!productId || !(Number(price) > 0)) stop("Use: node price-feed.mjs send <productId> <price>");
  const list = await call("GET"); if (list.status !== 200) { show(list); process.exit(1); }
  const p = list.data.products.find((x) => x.productId === productId); if (!p) stop("That product isn't on your list. Run: node price-feed.mjs products");
  show(await call("POST", event({ productId, price: Number(price), sourceUrl: p.url })));
} else stop("Use one of: test, practice, products, send");
