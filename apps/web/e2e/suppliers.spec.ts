import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { makeAdmin } from "../../../tests/db/helpers";
import { db, signIn, totp } from "./support";

const TOOL = fileURLToPath(new URL("../../../scripts/price-feed/price-feed.mjs", import.meta.url)), CLOSED = "https://fixture-closed.com.au/bosch-gws700-angle-grinder";

test("an outside supplier is connected, tried out, and gives a price for a store that refuses us", async ({ page }) => {
  test.setTimeout(150_000); page.setDefaultTimeout(20_000); const shot = async (n: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/supplier-${n}.png`, fullPage: true }); };
  const owner = await makeAdmin("super_admin"); await signIn(page, owner.email); await page.getByLabel("Code").fill(totp(owner.secret, Date.now() + 30_000)); await page.getByRole("button", { name: "Continue" }).click(); await expect(page).toHaveURL(/\/dashboard$/);
  await page.getByLabel("Product link").fill(CLOSED); await page.getByRole("button", { name: "Track price" }).click(); await page.getByRole("link", { name: "Open the product" }).click({ timeout: 90_000 }); await expect(page).toHaveURL(/\/products\/[0-9a-f-]{36}/); const product = page.url();
  const store = (await db.query(`select r.name from retailers r join retailer_domains d on d.retailer_id = r.id where d.domain = 'fixture-closed.com.au'`)).rows[0].name as string;

  await page.goto("/admin"); const menu = page.getByRole("navigation", { name: "Administration" }); await menu.getByRole("link", { name: "Price suppliers" }).click(); await expect(page.getByRole("heading", { name: "Price suppliers", level: 1 })).toBeVisible(); await expect(menu.locator("[aria-current=page]")).toHaveText("Price suppliers"); await page.getByText("Connect a price supplier").click(); const form = page.locator("details").filter({ hasText: "Connect a price supplier" }).first();
  await form.getByLabel("Name").fill("The analyst"); await form.getByLabel(/^Entered by staff/).check(); await form.getByLabel(new RegExp(store)).check(); await form.getByLabel(/^Why we may use/).fill("Agreement of 24 December 2026"); await form.getByLabel("Reason").fill("First connection"); await form.getByRole("button", { name: "Make the connection" }).click();
  const env = { ...process.env, PRICE_FEED_URL: (await page.getByTestId("supplier-address").textContent())!, PRICE_FEED_KEY: (await page.getByTestId("supplier-key").textContent())! }; expect(env.PRICE_FEED_KEY).toMatch(/^[0-9a-f]{64}$/);
  const tool = async (...a: string[]) => { const r = await promisify(execFile)(process.execPath, [TOOL, ...a], { env }).catch((e: { stdout: string; stderr: string }) => e); return r.stdout + r.stderr; };
  expect(await tool("test")).toContain(`"mode": "test"`); expect(await tool("practice")).toContain("staff_needed"); Object.assign(env, { PRICE_FEED_STAFF: "S-12" }); expect(await tool("practice")).toContain(`"checked"`); const list = JSON.parse((await tool("products")).replace(/^HTTP 200\n/, "")) as { products: { productId: string; url: string }[] }; expect(list.products.map((p) => p.url)).toContain(CLOSED); expect(list.products.every((p) => p.url.startsWith("https://fixture-closed.com.au/"))).toBe(true); const id = list.products.find((p) => p.url === CLOSED)!.productId;
  expect(await tool("send", id, "149.00")).toContain("test_mode"); expect((await page.request.post(env.PRICE_FEED_URL, { data: { eventType: "connection.test" } })).status()).toBe(401); expect((await page.request.get("/api/webhooks/prices/nothing")).status()).toBe(401);

  const mine = page.locator("li").filter({ hasText: env.PRICE_FEED_URL.split("/").pop()! });
  await page.reload(); await expect(page.getByTestId("supplier-key")).toHaveCount(0); await expect(mine.getByText("Test mode", { exact: true })).toBeVisible(); await expect(page.getByText("The connection is in test mode.").first()).toBeVisible();
  const where = mine.locator("details").filter({ hasText: "Where we ask" }); await where.locator("summary").click(); await where.getByLabel("Their address").fill("https://127.0.0.1/ask"); await where.getByLabel("Reason").fill("First address"); await where.getByRole("button", { name: "Save address" }).click(); await expect(where.getByText("Enter a public address")).toBeVisible();
  await where.getByLabel("Their address").fill("https://prices.example.com/ask"); await where.getByRole("button", { name: "Save address" }).click(); await expect(mine.getByText("we ask https://prices.example.com/ask, once this is live")).toBeVisible();
  const trial = mine.locator("details").filter({ hasText: "Send a practice request" }); await trial.locator("summary").click(); await trial.getByLabel("Reason").fill("Trying it"); await trial.getByRole("button", { name: "Send it" }).click(); await expect(page.getByText("Practice product").first()).toBeVisible();
  const live = mine.locator("details").filter({ hasText: "Go live" }); await live.locator("summary").click(); await live.getByLabel("Reason").fill("The practice run worked"); await live.getByRole("button", { name: "Go live" }).click(); await expect(page.getByRole("status").filter({ hasText: "Prices they send are now used" })).toBeVisible();
  expect(await tool("send", id, "149.00")).toContain(`"accepted"`); await page.reload(); await expect(page.getByText("Accepted", { exact: true }).first()).toBeVisible(); await expect(page.getByText("Staff S-12").first()).toBeVisible(); await expect(page.getByText("Couldn't be reached").first()).toBeVisible(); await shot("admin");
  await expect(async () => { await page.goto(product); await expect(page.getByText("$149", { exact: true }).first()).toBeVisible({ timeout: 2000 }); }).toPass({ timeout: 90_000 }); await expect(page.getByText("Can't be tracked")).toHaveCount(0); await shot("product");
});
