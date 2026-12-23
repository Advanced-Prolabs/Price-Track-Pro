import https from "node:https";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

/** Made-up shops, served only to the end-to-end tests. They stand in for the internet, not for the extractor. */
export const SHOPS = ["fixture-tools.com.au", "fixture-hardware.com.au", "fixture-lamps.com.au", "fixture-closed.com.au"];
const prices: Record<string, number> = { "fixture-tools.com.au": 24900, "fixture-hardware.com.au": 26900, "fixture-closed.com.au": 25900 };
const money = (c: number) => (c / 100).toFixed(2);
const product = (host: string) => {
  const p = money(prices[host]!), name = "Makita DHP486Z 18V Brushless Hammer Drill";
  return `<!doctype html><html lang="en-AU"><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name, brand: { "@type": "Brand", name: "Makita" }, mpn: "DHP486Z", gtin13: "0088381886437", offers: { "@type": "Offer", price: p, priceCurrency: "AUD", availability: "https://schema.org/InStock" } })}</script></head>
  <body><main><h1>${name}</h1><p>Model DHP486Z</p><div class="price">$${p}</div><button>Add to cart</button></main><aside><h2>You may also like</h2><div class="price">$19.00</div></aside></body></html>`;
};

/** Products in one template, whose price has an unusual name. */
const lamp = (n: number) => { const p = money(4900 + n * 1000), name = `Acme Lamp LX${n}00`; return `<!doctype html><html lang="en-AU"><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name, sku: `LX${n}00`, offers: { "@type": "Offer", price: p, priceCurrency: "AUD" } })}</script></head><body style="font-family:sans-serif;margin:40px"><main><h1 class="lamp-name">${name}</h1><div class="lamp-box"><span class="lamp-amount" style="font-size:36px">$${p}</span></div><button>Add to cart</button></main></body></html>`; };
/** A shop that refuses automated visits and serves people. Its page names the product; the price, the old price and the stock come as three separate answers. */
const SAW = "Makita DHS680Z 18V Circular Saw";
const closed = `<!doctype html><html lang="en-AU"><head><title>${SAW}</title><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: SAW, sku: "DHS680Z", brand: { "@type": "Brand", name: "Makita" } })}</script></head><body style="font-family:sans-serif;margin:40px"><header>Hello Samira Example <a href="/account">samira@example.com</a></header><main><h1>${SAW}</h1><div class="now" style="font-size:36px"></div><s class="was"></s><p class="stock"></p><button>Add to cart</button></main>
<script src="/app.js" defer></script></body></html>`;
/** Fetched like any store's program code, so the answers come a moment after the page. */
const closedApp = `const get = (u, o) => fetch(u, o).then((r) => r.json()); get("/api/price/DHS680Z").then((d) => { document.querySelector(".now").textContent = "$" + d.item.sellPrice.toFixed(2); }); get("/api/details?sku=DHS680Z").then((d) => { document.querySelector(".was").textContent = "$" + d.item.wasPrice.toFixed(2); });
const x = new XMLHttpRequest(); x.open("GET", "/api/stock/DHS680Z"); x.onload = () => { document.querySelector(".stock").textContent = JSON.parse(x.responseText).availability === "InStock" ? "In stock" : ""; }; x.send(); get("/api/account/me", { headers: { authorization: "Bearer SECRET-SIGN-IN-9876543210" } });`;
/** Two prices with nothing to say which one is right. */
const unclear = `<!doctype html><html lang="en-AU"><head><title>Acme Desk Lamp DL9</title></head><body style="font-family:sans-serif;margin:0"><main><h1 style="position:absolute;left:40px;top:40px;margin:0">Acme Desk Lamp DL9</h1><p class="alpha" style="position:absolute;left:40px;top:120px;margin:0;font-size:36px">$249</p><p class="beta" style="position:absolute;left:40px;top:220px;margin:0;font-size:36px">$279</p><button style="position:absolute;left:40px;top:320px;width:200px;height:50px">Add to cart</button></main></body></html>`;

export async function startShops(tls: { key: Buffer; cert: Buffer }, controlPort: number) {
  const shop = https.createServer(tls, (q, r) => {
    const host = (q.headers.host ?? "").split(":")[0]!, send = (s: number, b: string, t = "text/html") => { r.writeHead(s, { "content-type": t }); r.end(b); };
    if (q.url === "/robots.txt") return send(200, "User-agent: *\nDisallow: /private/", "text/plain");
    // This shop refuses our price reader, which gives its own name, so the app must stop there. A person's browser gets the page.
    if (host === "fixture-closed.com.au" && !/PriceTrackPro/.test(q.headers["user-agent"] ?? "")) {
      const json = (o: object) => send(200, JSON.stringify(o), "application/json"), now = prices[host]! / 100;
      if (q.url === "/saw") return send(200, closed); if (q.url === "/app.js") return void setTimeout(() => send(200, closedApp, "text/javascript"), 150); if (q.url === "/api/price/DHS680Z") return json({ item: { sku: "DHS680Z", sellPrice: now } });
      if (q.url === "/api/details?sku=DHS680Z") return json({ item: { sku: "DHS680Z", name: SAW, wasPrice: 299 } }); if (q.url === "/api/stock/DHS680Z") return json({ sku: "DHS680Z", availability: "InStock" });
      if (q.url === "/api/account/me") return json({ name: "Samira Example", email: "samira@example.com", sku: "DHS680Z", price: 1 });
      // One whose price is also published as data, so it is certain at once.
      if (q.url === "/lamp") return send(200, lamp(5).replaceAll("99.00", money(prices[host]!)));
      if (q.url === "/check") return send(200, "<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>");
    }
    if (host === "fixture-closed.com.au") return send(403, `<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>`);
    if (q.url === "/drill") return send(200, product(host));
    const n = /^\/products\/(\d)$/.exec(q.url ?? "")?.[1]; if (n) return send(200, lamp(Number(n)));
    // Lamps whose price also arrives as data, in a list with other products.
    const d = /^\/data\/(\d)$/.exec(q.url ?? "")?.[1]; if (d) return send(200, lamp(Number(d)).replace("</body>", `<script>console.error("Could not load recommendations for jo@example.com");fetch("/api/v1/stock?q=lamp&session=SECRET").then((r) => r.json())</script></body>`));
    if (q.url?.startsWith("/api/v1/stock")) return send(200, JSON.stringify({ results: [1, 2, 3, 4].map((k) => ({ sku: `LX${k}00`, title: `Acme Lamp LX${k}00`, cost: { sellNow: 4900 + k * 1000 } })) }), "application/json");
    if (q.url === "/unclear") return send(200, unclear);
    if (q.url === "/challenge") return send(403, `<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>`);
    return send(404, "<html><head><title>Not found</title></head><body>Not found</body></html>");
  }).listen(8098, "127.0.0.1");
  await new Promise((r) => shop.once("listening", r));
  const port = (shop.address() as AddressInfo).port;
  // The extractor leaves through this proxy, which knows only the made-up shops.
  const internet = http.createServer((_, r) => { r.writeHead(502); r.end(); });
  internet.on("connect", (q, sock) => {
    if (!SHOPS.some((s) => q.url === `${s}:443`)) return void sock.end("HTTP/1.1 502 Unknown host\r\n\r\n");
    const up = net.connect(port, "127.0.0.1", () => { sock.write("HTTP/1.1 200 OK\r\n\r\n"); up.pipe(sock); sock.pipe(up); });
    up.on("error", () => sock.destroy()); sock.on("error", () => up.destroy());
  });
  await new Promise<void>((r) => internet.listen(0, "127.0.0.1", r));
  // Lets a test change a shop's price: GET /set?host=...&cents=...
  http.createServer((q, r) => { const u = new URL(q.url!, "http://x"); if (u.pathname === "/set") prices[u.searchParams.get("host")!] = Number(u.searchParams.get("cents")); r.end("ok"); }).listen(controlPort, "127.0.0.1");
  return new URL(`http://127.0.0.1:${(internet.address() as AddressInfo).port}`);
}
