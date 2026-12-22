import { expect, test } from "@playwright/test";
import { makeUser } from "../../../tests/db/helpers";
import { db, link, mail, PASSWORD, signIn, totp } from "./support";

test("private pages need a sign-in", async ({ page }) => {
  await page.goto("/products"); await expect(page).toHaveURL(/\/login\?next=%2Fproducts/);
  await page.goto("/login?next=https://evil.example"); const u = await makeUser({ trial: true });
  await page.getByLabel("Email address").fill(u.email); await page.getByLabel("Password").fill(PASSWORD); await page.getByRole("button", { name: "Sign in" }).click(); await expect(page).toHaveURL(/\/dashboard$/);
});
test("one customer cannot open another customer's product", async ({ page }) => {
  const a = await makeUser({ trial: true }), b = await makeUser({ trial: true });
  const m = (await db.query(`insert into monitored_products (user_id, name) values ($1, 'Secret gift') returning id`, [a.id])).rows[0].id;
  await signIn(page, b.email); await expect(page).toHaveURL(/dashboard/); await page.goto(`/products/${m}`); await expect(page.getByText("Secret gift")).toHaveCount(0); await expect(page.getByText("Page not found")).toBeVisible();
});
test("explains clearly when a page cannot be tracked", async ({ page }) => {
  const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
  for (const [url, text] of [["https://fixture-tools.com.au/private/drill", /asks automated tools not to read/], ["https://fixture-tools.com.au/gone", /no longer exists/], ["http://169.254.169.254/latest/meta-data", /can't open this link/]] as const) {
    await page.goto("/products/add"); await page.getByLabel("Product link").fill(url); await page.getByRole("button", { name: "Check price" }).click(); await expect(page.getByText(text)).toBeVisible({ timeout: 40_000 });
  }
});
test("resets a forgotten password", async ({ page }) => {
  const u = await makeUser({ trial: true }); await page.goto("/forgot"); await page.getByLabel("Email address").fill(u.email); await page.getByRole("button", { name: "Send link" }).click(); await expect(page.getByRole("status")).toBeVisible();
  // Asked for on one device, opened on another.
  await page.context().clearCookies(); await page.goto(link((await mail(u.email, /reset/i)).HTML)); await page.getByLabel("New password").fill("another-long-one-7"); await page.getByRole("button", { name: "Save password" }).click(); await expect(page).toHaveURL(/dashboard/);
  await page.context().clearCookies(); await signIn(page, u.email); await expect(page.getByText("don't match an account")).toBeVisible(); await signIn(page, u.email, "another-long-one-7"); await expect(page).toHaveURL(/dashboard/);
});
test("two-step sign-in, data download and account deletion", async ({ page }) => {
  const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/); await page.goto("/settings");
  await page.getByRole("button", { name: "Set up two-step sign-in" }).click(); const secret = (await page.getByTestId("mfa-secret").textContent())!;
  await page.getByLabel("6-digit code").last().fill(totp(secret)); await page.getByRole("button", { name: "Turn on", exact: true }).last().click(); await expect(page.getByText("Two-step sign-in is on.")).toBeVisible();
  await page.context().clearCookies(); await signIn(page, u.email); await expect(page).toHaveURL(/\/mfa/);
  await page.goto("/settings"); await expect(page).toHaveURL(/\/mfa/);
  await page.getByLabel("Code").fill(totp(secret, Date.now() + 30_000)); await page.getByRole("button", { name: "Continue" }).click(); await expect(page).toHaveURL(/dashboard|settings/);
  const [file] = await Promise.all([page.waitForEvent("download"), page.goto("/settings").then(() => page.getByRole("link", { name: "Download my data" }).click())]); expect(file.suggestedFilename()).toBe("price-track-pro-data.json");
  page.on("dialog", (d) => void d.accept()); await page.getByLabel(/Type .* to confirm/).fill(u.email); await page.getByRole("button", { name: "Delete my account" }).click();
  await expect.poll(async () => (await db.query(`select 1 from auth.users where id = $1`, [u.id])).rowCount).toBe(0);
});
test("every page fits a phone and has one main heading", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 }); const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/); const errors: string[] = []; page.on("console", (m) => { if (m.type() === "error") errors.push(`${page.url()}: ${m.text()}`); });
  for (const p of ["/", "/pricing", "/help", "/bot", "/legal/terms", "/legal/privacy", "/dashboard", "/products", "/products/add", "/compare", "/history", "/alerts", "/notifications", "/subscription", "/settings", "/support"]) {
    await page.goto(p);
    // Wait for the page itself. On a slow computer the loading placeholder is still showing at this point.
    await expect(page.getByRole("heading", { level: 1 }), p).toHaveCount(1); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${p} is too wide`).toBeLessThanOrEqual(0);
  }
  expect(errors).toEqual([]);
});
