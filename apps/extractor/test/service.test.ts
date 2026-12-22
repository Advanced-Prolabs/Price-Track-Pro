import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { ExtractionService } from "../src/service";

const ld = (price: string) => `<script type="application/ld+json">{"@type":"Product","name":"Makita DHP486Z Drill","offers":{"@type":"Offer","price":"${price}","priceCurrency":"AUD","availability":"InStock"}}</script>`;
const shell = (head: string, body: string) => `<html lang="en-AU"><head><title>Drill</title>${head}</head><body><main><h1>Makita DHP486Z Drill</h1>${body}</main></body></html>`;
let shop: http.Server, host: string, service: ExtractionService, internal: http.Server, internalHost: string;
let internalHits = 0; const seen: { path: string; ua: string }[] = [];

beforeAll(async () => {
  internal = http.createServer((_, r) => { internalHits++; r.setHeader("access-control-allow-origin", "*"); r.end("secret"); }).listen(0, "127.0.0.1");
  await new Promise((r) => internal.once("listening", r)); internalHost = `127.0.0.1:${(internal.address() as AddressInfo).port}`;
  shop = http.createServer((q, r) => {
    seen.push({ path: q.url!, ua: q.headers["user-agent"]! });
    const html = (b: string, s = 200) => { r.writeHead(s, { "content-type": "text/html" }); r.end(b); };
    switch (q.url) {
      case "/robots.txt": r.setHeader("content-type", "text/plain"); return r.end("User-agent: *\nDisallow: /private/\nUser-agent: PriceTrackPro\nDisallow: /private/\nDisallow: /nobots/");
      case "/static": return html(shell(ld("249.00"), `<div class="price">$249</div><button>Add to cart</button>`));
      case "/js": return html(shell(ld("249.00"), `<div id="p"></div><script>setTimeout(()=>fetch('/api').then(r=>r.json()).then(d=>{document.getElementById('p').innerHTML='<span class="was"><s>$299</s></span> <span style="font-size:32px">$'+d.pricing.now+'</span><button>Add to cart</button>'}),200)</script>`));
      case "/api": r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ name: "Makita DHP486Z Drill", pricing: { now: 249, was: 299 } }));
      case "/captcha": return html(`<html><head><title>Just a moment...</title></head><body><div id="challenge-stage"></div></body></html>`, 403);
      case "/js-captcha": return html(shell("", `<script>document.title='Verify you are human';document.body.innerHTML='<p>Verify you are human</p>'</script><button>Add to cart</button>`));
      case "/attack": return html(shell(ld("249.00"), `<div id="p"></div><script>fetch('http://${internalHost}/').catch(()=>{});new Image().src='http://169.254.169.254/';setTimeout(()=>{document.getElementById('p').textContent='$249'},300)</script>`));
      case "/hop": r.writeHead(302, { location: "/private/x" }); return r.end();
      case "/js-hop": return html(shell(ld("249.00"), `<script>location.href='http://${internalHost}/'</script>`));
      default: return html("<html><title>Not found</title></html>", 404);
    }
  }).listen(0, "127.0.0.1");
  await new Promise((r) => shop.once("listening", r)); host = `127.0.0.1:${(shop.address() as AddressInfo).port}`;
  service = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([host]), sandbox: false });
  await service.start();
});
afterAll(async () => { await service.stop(); shop.close(); internal.close(); });
const run = (path: string, x = {}) => service.extract({ url: `http://${host}${path}`, ...x });
const tries = (path: string) => seen.filter((s) => s.path === path).length;

describe("extraction service", () => {
  it("confirms from the plain page without opening a browser", async () => {
    const { result } = await run("/static");
    expect(result).toMatchObject({ status: "confirmed", amountCents: 24900, currency: "AUD", method: "static" }); expect(tries("/static")).toBe(1);
  });
  it("opens a browser when the price needs JavaScript", async () => {
    const { result } = await run("/js");
    expect(result, JSON.stringify(result)).toMatchObject({ status: "confirmed", amountCents: 24900, originalCents: 29900, method: "browser" });
    expect(result.confidence.signals.map((s) => s.source).sort()).toContain("network");
  });
  it("says who it is", () => expect(new Set(seen.map((s) => s.ua))).toEqual(new Set(["Mozilla/5.0 (compatible; PriceTrackPro/1.0; +https://ptp.example/bot)"])));
  it("stops at a CAPTCHA and does not try again with a browser", async () => {
    expect((await run("/captcha")).result).toMatchObject({ status: "blocked", reason: "access_denied", amountCents: null }); expect(tries("/captcha")).toBe(1);
  });
  it("recognises a CAPTCHA that appears in the browser", async () => expect((await run("/js-captcha")).result).toMatchObject({ status: "blocked", reason: "challenge" }));
  it("obeys robots.txt, also after a redirect", async () => {
    expect((await run("/private/a")).result).toMatchObject({ status: "blocked", reason: "robots_disallowed" }); expect((await run("/nobots/a")).result.reason).toBe("robots_disallowed");
    expect((await run("/hop")).result.reason).toBe("robots_disallowed"); expect(seen.some((s) => s.path.startsWith("/private"))).toBe(false);
  });
  it("keeps a hostile page away from internal services", async () => {
    await run("/attack"); const r = await run("/js-hop"); expect(internalHits).toBe(0); expect(r.result.status).not.toBe("confirmed");
  });
  it("reports removed pages and unsafe addresses", async () => {
    expect((await run("/gone")).result).toMatchObject({ status: "product_unavailable", reason: "not_found" });
    expect((await service.extract({ url: "http://169.254.169.254/" })).result.reason).toBe("unsafe_url");
  });
});

describe("private API", () => {
  it("needs the token", async () => {
    const s = createServer(service, "x".repeat(32)).listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r));
    const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`; const post = (h: Record<string, string>, body = JSON.stringify({ url: `http://${host}/static` })) => fetch(`${at}/v1/extract`, { method: "POST", headers: h, body });
    expect((await post({})).status).toBe(401); expect((await post({ authorization: `Bearer ${"y".repeat(32)}` })).status).toBe(401);
    const ok = await post({ authorization: `Bearer ${"x".repeat(32)}` }); expect((await ok.json()).result.amountCents).toBe(24900);
    expect((await post({ authorization: `Bearer ${"x".repeat(32)}` }, "{")).status).toBe(400); s.close();
    expect(() => createServer(service, "short")).toThrow();
  });
});
