import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchTemplate, parseConfig } from "@ptp/engine";
import { ExtractionService, type ExtractRequest } from "../src/service";
import { takeShot } from "../src/browser";
import { CookieJar } from "../src/cookies";
import { startShop, type Shop } from "./shop";

let shop: Shop, service: ExtractionService;
beforeAll(async () => { shop = await startShop(); service = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([shop.host]), sandbox: false, browserSlots: 3, waitUnitMs: 20 }); await service.start(); });
afterAll(async () => { await service.stop(); await shop.close(); });
const open = (path: string, x: Partial<ExtractRequest> = {}) => service.extract({ url: `http://${shop.host}${path}`, order: ["browser"], ...x });
const brief = (r: Awaited<ReturnType<typeof open>>) => ({ status: r.result.status, cents: r.result.amountCents, reason: r.result.reason });

describe.concurrent("choosing between methods", () => {
  const tried = (r: Awaited<ReturnType<typeof open>>) => r.insight!.attempts.map((a) => [a.method, a.ok, a.agreed]);
  it("compares the page's own data with the browser, and says whether they agree", async () => {
    const r = await open("/plain", { order: ["page", "browser"], compare: true }); expect(brief(r)).toMatchObject({ status: "confirmed", cents: 24900 }); expect(tried(r)).toEqual([["page", true, true], ["browser", true, null]]); expect(r.insight!.channel).toBe("browser");
  });
  it("believes the page a shopper sees when the two differ", async () => {
    const r = await open("/stale", { order: ["page", "browser"], compare: true }); expect(brief(r)).toMatchObject({ status: "confirmed", cents: 22900 }); expect(tried(r)[0]![2]).toBe(false);
  });
  it("opens the browser when a cheap source shows a new price, and not when it shows the known one", async () => {
    expect((await open("/plain", { order: ["page", "browser"], currentCents: 24900 })).insight!.browserMs).toBe(0); const r = await open("/plain", { order: ["page", "browser"], currentCents: 19900 }); expect(r.insight!.browserMs).toBeGreaterThan(0); expect(brief(r)).toMatchObject({ status: "confirmed", cents: 24900 });
  });
  it("notices a shop with public product data, and reads it without opening the page", async () => {
    const found = (await open("/products/lamp", { order: ["page"] })).insight!.publicData; expect(found).toEqual({ platform: "shopify", currency: "AUD" }); const before = shop.hits.get("/products/lamp");
    const r = await open("/products/lamp", { order: ["public_data", "browser"], publicData: found, currentCents: 24900 }); expect(r.result).toMatchObject({ status: "confirmed", amountCents: 24900, originalCents: 29900, stock: "in_stock" }); expect(r.insight!.channel).toBe("public_data"); expect(shop.hits.get("/products/lamp")).toBe(before);
  });
  it("names what went wrong", async () => {
    expect((await open("/wall")).result.reason).toBe("consent_required"); expect((await open("/broken-app")).result.reason).toBe("render_failed"); expect((await open("/loop", { order: ["page"] })).result.reason).toBe("navigation_failed"); expect((await open("/loop")).result.reason).toBe("navigation_failed");
  });
  it("gives a slow page more time on the next try", async () => { const slow = { ready: { selector: null, settleMs: 200, timeoutMs: 1600 } }, saved = { config: slow, revision: 1, approved: true }; const b = await open("/delayed", { saved, patient: true }); expect(b.insight!.readiness!.ms).toBeGreaterThan(500); expect(b.result.status).toBe("confirmed"); });
});

describe.concurrent("pages that build themselves", () => {
  it.each([["/delayed", "a price that arrives late", 24900], ["/promo", "an old price that a promotion replaces", 19900], ["/fetches", "a price replaced by the store's own data", 24900], ["/lazy", "a price loaded on scrolling", 24900], ["/noisy", "a page that never stops talking to trackers", 24900], ["/cookies", "a price behind a cookie banner", 24900], ["/many", "eight amounts on one page", 24900]])("%s: %s", async (path, _, cents) => {
    const r = await open(path); expect(brief(r), JSON.stringify([r.result.candidates, r.insight?.readiness])).toEqual({ status: "confirmed", cents, reason: null }); expect(r.insight!.readiness!.outcome).toBe("ready");
  });
  it("sorts every other amount by what it means", async () => { const { result: r } = await open("/many"); expect(r).toMatchObject({ originalCents: 32900, memberCents: 22900, deliveryCents: 1200 }); expect([...new Set(r.candidates.map((c) => c.kind))]).toEqual(expect.arrayContaining(["current", "original", "member", "instalment", "delivery", "bundle", "saving"])); });
  it("never confirms a price that keeps changing", async () => { const r = await open("/flicker"); expect(r.insight!.readiness!.outcome).toBe("price_unstable"); expect(r.result.status).not.toBe("confirmed"); });
  it("moves the pointer and scrolls, so a price that waits for that is shown", async () => { expect(brief(await open("/pointer"))).toMatchObject({ status: "confirmed", cents: 24900 }); });
  it.each(["/check-page", "/late-check"])("%s: never points at, scrolls or clicks a human check", async (path) => {
    expect(brief(await open(path))).toMatchObject({ status: "blocked", reason: "challenge", cents: null }); expect([...shop.hits.keys()].filter((k) => k.startsWith(`/touched${path}`) && !k.includes("-before"))).toEqual([]);
  });
  it("stops at once when a page turns into a human check", async () => { const t = Date.now(), r = await open("/js-check"); expect(brief(r)).toMatchObject({ status: "blocked", reason: "challenge" }); expect(Date.now() - t).toBeLessThan(8000); });
  it("reads the chosen variant, its price and its stock", async () => { expect((await open("/variants?variant=2", { variantKey: "2" })).result).toMatchObject({ status: "confirmed", amountCents: 29900, stock: "out_of_stock" }); expect((await open("/variants", { variantKey: "9" })).result.reason).toBe("variant_not_found"); });
  it("keeps the currency the page states, and reads stock", async () => { expect((await open("/usd")).result).toMatchObject({ status: "confirmed", currency: "USD" }); expect((await open("/sold-out")).result).toMatchObject({ amountCents: 24900, stock: "out_of_stock" }); });
  it("follows a redirect, but not to a page the store keeps private", async () => { expect((await open("/moved")).result).toMatchObject({ status: "confirmed", amountCents: 24900 }); expect(brief(await open("/to-private"))).toMatchObject({ status: "blocked", reason: "robots_disallowed" }); expect(shop.hits.get("/private/x")).toBeUndefined(); });
  it("recognises pages that are missing or not a product", async () => { expect(brief(await open("/nope"))).toMatchObject({ status: "product_unavailable", reason: "not_found" }); expect((await open("/category")).result.reason).toBe("not_a_product_page"); });
  it("takes a picture only when the reading failed", async () => { expect((await open("/plain")).insight!.shot).toBeNull(); const s = (await open("/two-prices")).insight!.shot!; expect(Buffer.from(s.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8"); });
  it("does not open a browser when the page source is enough", async () => { const r = await open("/plain", { order: ["page", "browser"] }); expect(r.result.method).toBe("static"); expect(r.insight!.browserMs).toBe(0); });
});

describe("store knowledge", () => {
  const page = (n: number, x: Partial<ExtractRequest> = {}) => open(`/products/${n}`, { order: ["page", "browser"], ...x });
  it("suggests a configuration from one page, and it passes on other products", async () => {
    const d = await page(1, { mode: "discover" }), p = d.insight!.proposal!; expect(p.config).toMatchObject({ method: "static", productPaths: ["/products/*"], currency: "AUD", selectors: [{ kind: "current", css: "span.lamp-amount" }] }); expect(parseConfig(p.config).problems).toEqual([]);
    for (const n of [2, 3, 4]) { const t = await page(n, { mode: "test", saved: { config: p.config, revision: 1, approved: false } }); expect(t.insight!.test).toMatchObject({ passed: true, expected: 10_000 + n * 1000 }); expect(t.insight!.browserMs).toBe(0); }
  });
  it("fails a configuration that points at the wrong amount or at nothing", async () => {
    const cfg = (css: string) => ({ config: { selectors: [{ kind: "current", css }] }, revision: 2, approved: false });
    expect((await page(2, { mode: "test", saved: cfg("p") })).insight!.test).toMatchObject({ passed: false }); expect((await page(2, { mode: "test", saved: cfg("span.gone") })).insight!.test).toMatchObject({ passed: false, reason: "the saved price location was not found" });
    expect((await page(2, { mode: "test", saved: { config: {}, revision: 2, approved: false }, knownCents: 99 })).insight!.test).toMatchObject({ passed: false });
  });
  it("replays a saved page without visiting the store, and notices a new page design", async () => {
    const before = await page(5, { keepSnapshot: true }), hits = shop.hits.get("/products/5"); const saved = { config: { selectors: [{ kind: "current", css: "span.lamp-amount" }] }, revision: 3, approved: true };
    expect(service.replay({ snapshot: before.insight!.snapshot!, saved, knownCents: 15000 }).test).toMatchObject({ passed: true }); expect(shop.hits.get("/products/5")).toBe(hits);
    shop.layout.new = true;
    try { const after = await page(5, { saved }); expect(after.result).toMatchObject({ amountCents: 15000, selectors: { tried: 1, matched: 0 } }); expect(matchTemplate(after.insight!.structure!, [before.insight!.structure!]).similarity).toBeLessThan(1); } finally { shop.layout.new = false; }
  });
  it("uses a person's answer when the page alone can't settle it", async () => {
    const r = await open("/two-prices", { keepSnapshot: true }); expect(r.result.status).not.toBe("confirmed");
    const p = service.replay({ snapshot: r.insight!.snapshot!, knownCents: 27900, picked: "p.beta", propose: true }).proposal!; expect(p.config.selectors[0]).toEqual({ kind: "current", css: "p.beta" });
  });
});

describe("cookies between visits", () => {
  it("keeps a store's own cookies for a day at most, and never those of a robot check", async () => {
    const jar = new CookieJar(24), c = (name: string) => ({ name, value: "1", domain: "a.test", path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" }), given: { name: string }[] = [];
    const ctx = (names: string[]) => ({ cookies: async () => names.map(c), addCookies: async (x: { name: string }[]) => void given.push(...x) }) as never;
    await jar.keep(ctx(["consent", "cf_clearance", "datadome", "_abck", "region"]), "https://www.a.test/x"); expect(await jar.fill(ctx([]), "https://a.test/y")).toBe(2); expect(given.map((x) => x.name)).toEqual(["consent", "region"]);
    expect(await jar.fill(ctx([]), "https://b.test/")).toBe(0); jar.forget("https://a.test/"); expect(await jar.fill(ctx([]), "https://a.test/")).toBe(0);
    const old = new CookieJar(0); await old.keep(ctx(["consent"]), "https://a.test/"); await new Promise((r) => setTimeout(r, 5)); expect(await old.fill(ctx([]), "https://a.test/")).toBe(0);
  });
});

describe("the visible browser", () => {
  it("asks again when the browser refuses a picture, but not for ever", async () => {
    const page = (failures: number) => { let n = 0; return { tries: () => n, isClosed: () => false, viewportSize: () => null, screenshot: async () => { if (n++ < failures) throw new Error("Unable to capture screenshot"); return Buffer.from("picture"); } }; };
    const once = page(1), never = page(9); expect(await takeShot(once as never)).toMatchObject({ data: Buffer.from("picture").toString("base64") }); expect(await takeShot(never as never)).toBeNull(); expect(never.tries()).toBe(3);
  });
  const at = (path: string) => `http://${shop.host}${path}`;
  it("shows a page, lets a person point at the price, and refuses to buy", async () => {
    const v = await service.openSession({ id: "s1", url: at("/links"), minDelaySeconds: 1 }); expect(v).toMatchObject({ ended: null, title: "Drill", result: { status: "confirmed" } }); expect(v.shot!.data.length).toBeGreaterThan(2000);
    await expect(service.openSession({ id: "s2", url: at("/plain") })).rejects.toThrow("session_busy");
    // The heading is first, then the price, then a link, a buy button and a link to a page that asks for a human check.
    const box = async (sel: string) => { const s = (service.sessions as unknown as { s: { page: import("playwright").Page } }).s; const b = (await s.page.locator(sel).first().boundingBox())!; return { x: b.x + 20, y: b.y + b.height / 2 }; };
    expect((await service.act("s1", { kind: "pick", ...(await box(".price")) })).pick).toMatchObject({ cents: 24900, selector: "div.price" });
    expect((await service.act("s1", { kind: "click", ...(await box("button")) })).note).toContain("switched off"); 
    const next = await service.act("s1", { kind: "click", ...(await box("a[href='/plain']")) }); expect(next.url).toBe(at("/plain")); await service.act("s1", { kind: "back" });
    // The store asks for a human check: the session ends and nobody gets to answer it.
    const last = await service.act("s1", { kind: "click", ...(await box("a[href='/js-check']")) }); expect(last.ended ?? (await service.act("s1", { kind: "look" })).ended).toBe("store_refused:challenge");
    await expect(service.act("s1", { kind: "look" })).rejects.toThrow("session_over"); expect(service.stats().busy).toBe(0);
  });
  it("will not open a page the store keeps private, and ends when left alone", async () => {
    await expect(service.openSession({ id: "s3", url: at("/private/x") })).rejects.toThrow("page_not_allowed");
    await service.openSession({ id: "s4", url: at("/plain") }); await service.sessions.end("idle"); await expect(service.act("s4", { kind: "look" })).rejects.toThrow("session_over"); expect(service.stats()).toMatchObject({ busy: 0, session: null });
  });
});

describe("keeping browsers healthy", () => {
  it("reports a crash, then starts a new browser", async () => {
    const s = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([shop.host]), sandbox: false, browserSlots: 1 }); await s.start();
    try {
      const job = s.extract({ url: `http://${shop.host}/delayed`, order: ["browser"] }); await new Promise((r) => setTimeout(r, 1200)); const pool = (s as unknown as { pool: { browser: Promise<import("playwright").Browser> } }).pool; const cdp = await (await pool.browser).newBrowserCDPSession(); cdp.send("Browser.crash").catch(() => {});
      expect(brief(await job)).toMatchObject({ status: "extraction_failed", reason: "browser_crash" }); expect(brief(await s.extract({ url: `http://${shop.host}/plain`, order: ["browser"] }))).toMatchObject({ status: "confirmed", cents: 24900 });
      expect(s.stats()).toMatchObject({ crashes: 1, launches: 2, busy: 0, slots: 1 }); expect(s.stats().mb).toBeGreaterThan(50);
    } finally { await s.stop(); }
  });
  it("queues beyond its limit and never exceeds it", async () => {
    const s = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([shop.host]), sandbox: false, browserSlots: 2 }); await s.start(); let most = 0; const t = setInterval(() => { most = Math.max(most, s.stats().busy); }, 50);
    try { const all = await Promise.all(Array.from({ length: 6 }, (_, i) => s.extract({ url: `http://${shop.host}/products/${i + 1}`, order: ["browser"] }))); expect(all.map((r) => r.result.amountCents)).toEqual([11000, 12000, 13000, 14000, 15000, 16000]); expect(most).toBe(2); } finally { clearInterval(t); await s.stop(); }
  });
});

// Alone, because a human check met by another test at the same address makes the reader forget its cookies.
describe("cookies that last", () => {
  it("accepts the cookie banner, even a late one in a hidden part of the page, and remembers the answer", async () => {
    const { unpackSnapshot } = await import("../src/snapshot"), title = (r: Awaited<ReturnType<typeof open>>) => /<title>(.*?)<\/title>/.exec(unpackSnapshot(r.insight!.snapshot!).html)![1];
    expect(title(await open("/cookies", { keepSnapshot: true }))).toBe("accepted");
    const late = await open("/late-cookies", { keepSnapshot: true }); expect(brief(late)).toMatchObject({ status: "confirmed", cents: 24900 }); expect(title(late)).toBe("accepted");
    expect(title(await open("/late-cookies", { keepSnapshot: true }))).toBe("remembered");
  });
});

describe("a store's own browser settings", () => {
  it("changes window, language and time zone, but never our name, hidden or in a visible window", async () => {
    const { unpackSnapshot } = await import("../src/snapshot");
    for (const visible of process.env.CI || process.platform !== "linux" || (await import("node:child_process")).spawnSync("which", ["Xvfb"]).status !== 0 ? [false] : [false, true]) {
      const saved = { config: { browser: { width: 800, height: 700, locale: "en-NZ", timezone: "Pacific/Auckland", visible } }, revision: 1, approved: true }, r = await open("/about-me", { saved, keepSnapshot: true }), html = unpackSnapshot(r.insight!.snapshot!).html;
      expect(/<title>(.*?)<\/title>/.exec(html)![1]).toBe("800x700 en-NZ Pacific/Auckland PriceTrackPro"); expect(brief(r)).toMatchObject({ status: "confirmed", cents: 24900 });
    }
  });
});
