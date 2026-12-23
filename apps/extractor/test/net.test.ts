import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fetchPage } from "../src/fetch";
import { checkUrl, EgressProxy, isPublicAddress } from "../src/net";

describe("address checks", () => {
  it.each(["127.0.0.1", "10.0.0.1", "172.16.5.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "168.63.129.16", "::1", "::", "fe80::1", "fc00::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "nonsense"])("refuses %s", (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(["1.1.1.1", "13.54.10.1", "2606:4700::1111"])("accepts %s", (ip) => expect(isPublicAddress(ip)).toBe(true));
  it.each(["ftp://a.com", "file:///etc/passwd", "http://localhost/", "http://127.0.0.1/", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://[::ffff:169.254.169.254]/", "http://metadata.google.internal/", "http://db/", "https://a.com:8443/", "https://user:pw@a.com/", "http://LOCALHOST./", "gopher://a.com", "not a url"])("refuses %s", (u) => expect(() => checkUrl(u)).toThrow());
  it("accepts a shop", () => expect(checkUrl("https://www.jbhifi.com.au/products/x").hostname).toBe("www.jbhifi.com.au"));
});

describe("egress proxy", () => {
  let secret: http.Server, secretHost: string, hits = 0, shop: http.Server, shopHost: string, egress: EgressProxy, proxy: string;
  let answers: string[] = [];
  beforeAll(async () => {
    secret = http.createServer((_, r) => { hits++; r.end("secret"); }).listen(0, "127.0.0.1");
    await new Promise((r) => secret.once("listening", r)); secretHost = `127.0.0.1:${(secret.address() as AddressInfo).port}`;
    shop = http.createServer((q, r) => {
      if (q.url === "/redirect-internal") { r.writeHead(302, { location: `http://${secretHost}/` }); return r.end(); }
      if (q.url === "/redirect-metadata") { r.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }); return r.end(); }
      if (q.url === "/loop") { r.writeHead(302, { location: "/loop" }); return r.end(); }
      if (q.url === "/huge") { r.writeHead(200, { "content-type": "text/html" }); return r.end("x".repeat(3000)); }
      if (q.url === "/slow") return; r.setHeader("content-type", "text/html"); r.end("ok");
    }).listen(0, "127.0.0.1");
    await new Promise((r) => shop.once("listening", r)); shopHost = `127.0.0.1:${(shop.address() as AddressInfo).port}`;
    egress = new EgressProxy({ allowHosts: new Set([shopHost]), resolve: async () => answers }); proxy = await egress.start();
  });
  afterAll(async () => { await egress.stop(); secret.close(); shop.close(); });
  const get = (path: string, x = {}) => fetchPage(path.startsWith("http") ? path : `http://${shopHost}${path}`, { proxy, userAgent: "t", allowHosts: new Set([shopHost]), timeoutMs: 1500, ...x });

  it("fetches an ordinary page", async () => expect((await get("/")).body).toBe("ok"));
  it.each(["/redirect-internal", "/redirect-metadata"])("stops at %s", async (p) => { await expect(get(p)).rejects.toMatchObject({ kind: "unsafe_url" }); expect(hits).toBe(0); });
  it.each([[["127.0.0.1"]], [["10.0.0.5"]], [["1.1.1.1", "169.254.169.254"]], [["::ffff:127.0.0.1"]]])("refuses a name that resolves to %s", async (a) => {
    answers = a; await expect(get("https://shop.com.au/x")).rejects.toMatchObject({ kind: "unsafe_url" }); await expect(get("http://shop.com.au/x")).rejects.toMatchObject({ kind: "unsafe_url" });
  });
  it("stops loops, slow pages and oversized pages", async () => {
    await expect(get("/loop")).rejects.toMatchObject({ kind: "navigation_failed" }); await expect(get("/slow")).rejects.toMatchObject({ kind: "timeout" }); await expect(get("/huge", { maxBytes: 1000 })).rejects.toMatchObject({ kind: "too_large" });
  });
});
