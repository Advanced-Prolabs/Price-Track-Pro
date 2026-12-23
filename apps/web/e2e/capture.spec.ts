import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { makeUser } from "../../../tests/db/helpers";
import { db, setPrice, signIn } from "./support";

const HOST = "fixture-closed.com.au", SAW = `https://${HOST}/saw`, SITE = "http://127.0.0.1:3000", MESSAGE = "This retailer requires assisted product capture. Open the product in your browser and click Capture Product. Price Track Pro will do the rest.";
const folder = () => mkdtempSync(join(tmpdir(), "ptp-ext-"));
/** The extension exactly as customers get it. With `allowed`, that one store is already allowed, since a test can't answer Chrome's own question. */
async function browser(allowed?: string): Promise<BrowserContext> {
  const ext = folder(); execFileSync("node", ["../extension/build.mjs", ext], { env: { ...process.env, NEXT_PUBLIC_APP_URL: SITE } });
  if (allowed) { const f = join(ext, "manifest.json"), m = JSON.parse(readFileSync(f, "utf8")) as { host_permissions: string[] }; m.host_permissions.push(`https://${allowed}/*`); writeFileSync(f, JSON.stringify(m)); }
  return chromium.launchPersistentContext(folder(), { channel: "chromium", ignoreHTTPSErrors: true, baseURL: SITE, viewport: { width: 1360, height: 900 }, locale: "en-AU", args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--enable-unsafe-extension-debugging", "--host-resolver-rules=MAP *.com.au 127.0.0.1:8098", "--ignore-certificate-errors", "--no-proxy-server"] });
}
/**
 * Presses the extension's button in the toolbar on one tab, which is what lets it read that tab. A test can't see the
 * small window that opens, so the same window is opened as a page and told which tab the customer was on.
 */
async function button(c: BrowserContext, tab: Page): Promise<Page> {
  const sw = c.serviceWorkers()[0] ?? (await c.waitForEvent("serviceworker")), at = new URL(sw.url()), s = await c.browser()!.newBrowserCDPSession(), send = s.send.bind(s) as unknown as (m: string, p: object) => Promise<{ targetInfos: { targetId: string; url: string }[] }>;
  const target = (await send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos.find((t) => t.url === tab.url())!; await tab.bringToFront(); await send("Extensions.triggerAction", { id: at.host, targetId: target.targetId });
  const id = await sw.evaluate(async (url) => (await (globalThis as unknown as Chrome).chrome.tabs.query({})).filter((t) => t.url === url).at(-1)!.id, tab.url());
  const p = await c.newPage(); p.on("request", (r) => { const u = new URL(r.url()); if (u.pathname === "/api/capture" && r.method() === "GET") asked.push(u.searchParams.get("url")); }); await p.setViewportSize({ width: 320, height: 420 }); await p.addInitScript((t) => { const q = (globalThis as unknown as Chrome).chrome.tabs; q.query = async () => [await q.get(t)]; }, id); await p.goto(new URL("popup.html", at).href); return p;
}
/** What the small windows asked our website about, in order. */
const asked: (string | null)[] = [];
interface Tab { id: number; url: string }
interface Chrome { chrome: { tabs: { query(q: object): Promise<Tab[]>; get(id: number): Promise<Tab> } } }
const shot = (p: Page, name: string) => (process.env.SHOTS ? p.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : null);

test("a store that refuses us is followed through the customer's own browser", async () => {
  test.setTimeout(240_000); await setPrice(HOST, 25900); const c = await browser();
  try {
    const u = await makeUser({ trial: true }), page = await c.newPage(); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
    // Our own look is refused. The product is kept, and the customer is offered the other way.
    await page.getByLabel("Product link").fill(SAW); await page.getByRole("button", { name: "Track price" }).click(); await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 60_000 }); await shot(page, "offer");
    expect(await page.getByRole("link", { name: "Open product" }).first().getAttribute("href")).toBe(SAW);

    // The refused product waits on the refresh page before any capture, and the home screen leads there.
    await page.goto("/refresh"); await expect(page.getByText("1 price needs a capture.")).toBeVisible(); const waiting = page.getByRole("main").getByRole("listitem").filter({ has: page.locator('a[href^="/products/"]') }); await expect(waiting).toHaveCount(1); await expect(waiting.getByText("Not captured yet")).toBeVisible(); expect(await waiting.getByRole("link", { name: "Open product" }).getAttribute("href")).toBe(SAW); await shot(page, "refresh-first");

    const store = await c.newPage(); await store.goto(SAW); await expect(store.getByText("$259.00")).toBeVisible();
    asked.length = 0; let pop = await button(c, store); await expect(pop.getByRole("heading", { name: "One thing first" })).toBeVisible(); await pop.close();
    expect(asked, "nothing about the page before the agreement").toEqual([null]);
    await page.goto("/capture"); await shot(page, "setup"); await page.getByRole("button", { name: "I agree" }).click(); await expect(page.getByText("You agreed")).toBeVisible();

    pop = await button(c, store); await expect(pop.getByRole("button", { name: "Capture Product" })).toBeVisible(); await shot(pop, "popup-ready"); await pop.getByRole("button", { name: "Capture Product" }).click();
    await expect(pop.getByRole("heading", { name: "Is $259.00 the price?" })).toBeVisible({ timeout: 40_000 }); await shot(pop, "popup-ask"); await pop.getByRole("button", { name: "Yes, it's $259.00" }).click(); await expect(pop.getByRole("heading", { name: "$259.00 recorded" })).toBeVisible({ timeout: 30_000 }); await shot(pop, "popup-done"); await pop.close();

    // A page that isn't at a store we know: we ask about the website, and never about the page.
    const other = await c.newPage(); await other.goto("https://not-a-store.com.au/accounts/12345?token=abc"); asked.length = 0; pop = await button(c, other); await expect(pop.getByRole("heading", { name: "Add this product first" })).toBeVisible(); expect(asked).toEqual([null, "https://not-a-store.com.au/"]); await pop.close(); await other.close();

    const row = (await db.query(`select c.*, l.owner_id, l.current_cents, l.original_cents, l.stock, l.next_check_at from captures c join product_listings l on l.id = c.listing_id where c.user_id = $1`, [u.id])).rows; expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ status: "recorded", owner_id: u.id, current_cents: 25900, original_cents: 29900, stock: "in_stock", next_check_at: null }); expect(row[0].requests).toBe(3);
    // Nothing about the person, and nothing that could sign in as them, has left the browser.
    expect(JSON.stringify(row[0].page)).not.toMatch(/Samira|samira@|SECRET-SIGN-IN|account\/me/);
    expect((await db.query(`select path from capture_endpoints e join retailer_domains d using (retailer_id) where d.domain = $1 order by path`, [HOST])).rows.map((r) => r.path)).toEqual(["/api/details", "/api/price/{sku}", "/api/stock/{sku}"]);

    await page.goto("/products"); await expect(page.getByText("Captured by you", { exact: true })).toBeVisible(); await expect(page.getByText("Monitoring", { exact: true })).toHaveCount(0); await page.getByRole("link", { name: "Makita DHS680Z 18V Circular Saw" }).click();
    await expect(page.getByRole("heading", { name: "Your captures" })).toBeVisible(); await expect(page.getByText("You capture this price in your own browser.")).toBeVisible(); await shot(page, "product");
    const m = page.url().split("/").pop()!; await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents) values ($1, 'price_below', 24000)`, [m]);

    // Later the price is old. One more capture updates the history and sends the alert.
    await db.query(`update product_listings set last_confirmed_at = now() - interval '4 days' where owner_id = $1`, [u.id]); await setPrice(HOST, 22900); await page.goto("/refresh"); await expect(page.getByText("Refresh needed")).toBeVisible(); await shot(page, "refresh");
    const [again] = await Promise.all([c.waitForEvent("page"), page.getByRole("link", { name: "Refresh Product" }).click()]); await expect(again.getByText("$229.00")).toBeVisible();
    pop = await button(c, again); await pop.getByRole("button", { name: "Capture Product" }).click(); await pop.getByRole("button", { name: "Yes, it's $229.00" }).click({ timeout: 40_000 }); await expect(pop.getByRole("heading", { name: "$229.00 recorded" })).toBeVisible({ timeout: 30_000 }); await pop.close();
    expect((await db.query(`select price_cents, previous_cents from alerts where user_id = $1`, [u.id])).rows).toEqual([{ price_cents: 22900, previous_cents: 25900 }]); expect((await db.query(`select count(*)::int as n from product_listings where owner_id = $1`, [u.id])).rows[0].n).toBe(1);

    // The store's own check for people is never passed on or worked around.
    await again.goto(`https://${HOST}/check`); pop = await button(c, again); await pop.getByRole("button", { name: "Capture Product" }).click(); await expect(pop.getByText("Finish the store's own check on the page.")).toBeVisible({ timeout: 30_000 });
  } finally { await c.close(); }
});
test("a captured product's price is recorded when the customer opens its page, once they turn that on", async () => {
  test.setTimeout(240_000); const LAMP = `https://${HOST}/lamp`; await setPrice(HOST, 9900); const c = await browser(HOST), badge = async () => (c.serviceWorkers()[0] ?? (await c.waitForEvent("serviceworker"))).evaluate(() => (globalThis as unknown as { chrome: { action: { getBadgeText(o: object): Promise<string> } } }).chrome.action.getBadgeText({}));
  try {
    const u = await makeUser({ trial: true }), page = await c.newPage(); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/); await page.goto("/capture"); await expect(page.getByText("4. Skip the click")).toHaveCount(0); await page.getByRole("button", { name: "I agree" }).click(); await expect(page.getByText("You agreed")).toBeVisible();
    await page.goto("/dashboard"); await page.getByLabel("Product link").fill(LAMP); await page.getByRole("button", { name: "Track price" }).click(); await expect(page.getByText(MESSAGE)).toBeVisible({ timeout: 60_000 });
    const store = await c.newPage(); await store.goto(LAMP); let pop = await button(c, store); await pop.getByRole("button", { name: "Capture Product" }).click(); await expect(pop.getByRole("heading", { name: "$99.00 recorded" })).toBeVisible({ timeout: 40_000 }); await pop.close(); await store.close();
    const rows = async () => (await db.query(`select on_visit, status, (result ->> 'cents')::int as cents from captures where user_id = $1 order by created_at`, [u.id])).rows, later = () => db.query(`with c as (update captures set created_at = created_at - interval '4 days' where user_id = $1) update product_listings set last_confirmed_at = last_confirmed_at - interval '4 days' where owner_id = $1`, [u.id]);
    expect(await rows()).toEqual([{ on_visit: false, status: "recorded", cents: 9900 }]); await later(); await setPrice(HOST, 8900);

    // Off: opening the page records nothing. The small window leads to the agreement, and shows how much is due.
    let again = await c.newPage(); await again.goto(LAMP); pop = await button(c, again); await expect(pop.getByRole("button", { name: "1 price needs a capture" })).toBeVisible(); expect(await badge()).toBe("1"); await expect(pop.getByRole("button", { name: "Record prices without a click" })).toBeVisible(); await shot(pop, "popup-due"); await pop.close();
    await page.goto("/capture"); await shot(page, "visits"); await page.getByRole("button", { name: "I agree" }).click(); await expect(page.getByText("You agreed")).toHaveCount(2);
    pop = await button(c, again); await expect(pop.getByText(`Prices at ${HOST} are recorded when you open your products.`)).toBeVisible(); await shot(pop, "popup-visits"); await pop.close(); await again.close(); expect(await rows()).toHaveLength(1);
    again = await c.newPage(); let loads = 0; again.on("request", (r) => { if (r.isNavigationRequest()) loads++; }); await again.goto(LAMP); await expect.poll(rows, { timeout: 30_000 }).toEqual([{ on_visit: false, status: "recorded", cents: 9900 }, { on_visit: true, status: "recorded", cents: 8900 }]); expect(loads, "the page is never loaded again").toBe(1); await expect.poll(badge).toBe("");
    pop = await button(c, again); await expect(pop.getByRole("heading", { name: "$89.00 recorded" })).toBeVisible(); await pop.close();

    // Another page of the same store isn't theirs, so nothing is sent. Taking the agreement back ends it at once, whatever the extension still remembers.
    await later(); await again.goto(SAW); await again.waitForTimeout(5000); expect(await rows()).toHaveLength(2); await page.goto("/capture"); await page.getByRole("button", { name: "Turn it off" }).click(); await expect(page.getByText("You agreed")).toHaveCount(1);
    const sent: string[] = [], sw = c.serviceWorkers()[0]!; c.on("request", (r) => { if (r.serviceWorker() && r.url().includes("/api/capture")) sent.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    // What the extension remembers is put back as it was before, as when the last answer is an hour old.
    await sw.evaluate(async (url) => { const s = (globalThis as unknown as { chrome: { storage: { local: { set(o: object): Promise<void> } } } }).chrome.storage.local; await s.set({ mine: { on_visit: true, due: 1, products: [{ url, variant: "", last: "2026-01-01T00:00:00Z" }] } }); }, LAMP);
    await again.goto(LAMP); await expect.poll(() => sent, { timeout: 15_000 }).toContain("GET /api/capture/products"); await again.waitForTimeout(3000); expect(sent, "the page never leaves the browser").not.toContain("POST /api/capture/visit"); expect(await rows()).toHaveLength(2);
    await page.goto("/products"); await page.getByRole("link", { name: "Acme Lamp LX500" }).click(); await expect(page.getByText("when you opened the page")).toHaveCount(1);
  } finally { await c.close(); await setPrice(HOST, 25900); }
});
test("a store we can check needs no capture, and other websites can't use the address", async ({ request }) => {
  test.setTimeout(150_000); const c = await browser();
  try {
    const u = await makeUser({ trial: true }), page = await c.newPage(); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/); await page.getByLabel("Product link").fill("https://fixture-tools.com.au/drill"); await page.getByRole("button", { name: "Track price" }).click(); await expect(page.getByText(/Monitoring has started/)).toBeVisible({ timeout: 60_000 }); await page.goto("/capture"); await page.getByRole("button", { name: "I agree" }).click(); await expect(page.getByText("You agreed")).toBeVisible();
    const store = await c.newPage(); await store.goto("https://fixture-tools.com.au/drill"); const pop = await button(c, store); await expect(pop.getByText("We check this page by ourselves. No capture is needed.")).toBeVisible();
  } finally { await c.close(); }
  for (const headers of [{}, { origin: "https://evil.example", "x-ptp-extension": "1" }, { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "x-ptp-extension": "1" }] as Record<string, string>[]) expect((await request.post("/api/capture", { data: {}, headers })).status()).toBe(403);
  expect((await request.get("/api/capture?url=https://x.com/a", { headers: { "x-ptp-extension": "1" } })).status()).toBe(401); expect((await request.get("/price-track-pro-extension.zip")).status()).toBe(200);
});
