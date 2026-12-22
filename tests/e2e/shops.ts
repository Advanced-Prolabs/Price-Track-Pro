import https from "node:https";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

/** Two made-up shops, served only to the end-to-end tests. They stand in for the internet, not for the extractor. */
export const SHOPS = ["fixture-tools.com.au", "fixture-hardware.com.au"];
const prices: Record<string, number> = { "fixture-tools.com.au": 24900, "fixture-hardware.com.au": 26900 };
const money = (c: number) => (c / 100).toFixed(2);
const product = (host: string) => {
  const p = money(prices[host]!), name = "Makita DHP486Z 18V Brushless Hammer Drill";
  return `<!doctype html><html lang="en-AU"><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "Product", name, brand: { "@type": "Brand", name: "Makita" }, mpn: "DHP486Z", gtin13: "0088381886437", offers: { "@type": "Offer", price: p, priceCurrency: "AUD", availability: "https://schema.org/InStock" } })}</script></head>
  <body><main><h1>${name}</h1><p>Model DHP486Z</p><div class="price">$${p}</div><button>Add to cart</button></main><aside><h2>You may also like</h2><div class="price">$19.00</div></aside></body></html>`;
};

export async function startShops(tls: { key: Buffer; cert: Buffer }, controlPort: number) {
  const shop = https.createServer(tls, (q, r) => {
    const host = (q.headers.host ?? "").split(":")[0]!, send = (s: number, b: string, t = "text/html") => { r.writeHead(s, { "content-type": t }); r.end(b); };
    if (q.url === "/robots.txt") return send(200, "User-agent: *\nDisallow: /private/", "text/plain");
    if (q.url === "/drill") return send(200, product(host));
    if (q.url === "/challenge") return send(403, `<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>`);
    return send(404, "<html><head><title>Not found</title></head><body>Not found</body></html>");
  }).listen(0, "127.0.0.1");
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
