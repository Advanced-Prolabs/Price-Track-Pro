import { expect, test, type Page } from "@playwright/test";
import { makeUser } from "../../../tests/db/helpers";
import { db, link, mail, makeDue, PASSWORD, setPrice, signIn } from "./support";

const email = `buyer${Date.now()}@example.test`;
test.beforeAll(async () => {
  await setPrice("fixture-tools.com.au", 24900); await setPrice("fixture-hardware.com.au", 26900);
  // Clears what an earlier run left in the local database.
  const old = `(select id from product_listings where url like 'https://fixture-%')`;
  await db.query(`delete from monitored_products where id in (select monitored_product_id from monitored_listings where listing_id in ${old})`);
  for (const t of ["alerts", "price_history_aggregates", "price_observations"]) await db.query(`delete from ${t} where listing_id in ${old}`);
  await db.query(`delete from product_listings where url like 'https://fixture-%'`);
});

const shoot = (page: Page) => async (n: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${n}.png`, fullPage: true }); };

test("a shopper signs up, tracks a product at two stores and is told when it gets cheaper", async ({ page }) => {
  const shot = shoot(page); test.setTimeout(240_000);
  await page.goto("/register");
  await page.getByLabel("Name (optional)").fill("Sam"); await page.getByLabel("Email address").fill(email); await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("status")).toContainText("Check buyer");
  await signIn(page, email); await expect(page.getByRole("alert").filter({ hasText: "Confirm your email" })).toBeVisible();

  await page.context().clearCookies(); // The email may be opened on another device.
  await page.goto(link((await mail(email, /confirm/i)).HTML));
  await expect(page.getByRole("heading", { name: "Start your free trial" })).toBeVisible();
  await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Start free trial" }).click();
  await expect(page).toHaveURL(/\/products\/add/);

  await page.getByLabel("Product link").fill("https://fixture-tools.com.au/drill?utm_source=ad"); await page.getByRole("button", { name: "Track price" }).click();
  await expect(page.getByText(/Monitoring has started\..*\$249/)).toBeVisible({ timeout: 60_000 }); await shot("tracked"); await page.getByRole("link", { name: "Open the product" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Hammer drill"); await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Hammer drill", exact: true })).toBeVisible();
  expect((await db.query(`select interval_minutes as n from monitored_products where name = 'Hammer drill' order by created_at desc limit 1`)).rows[0].n).toBe(360);

  await page.getByRole("link", { name: "Add another store" }).click();
  await page.getByLabel("Product link").fill("https://fixture-hardware.com.au/drill"); await page.getByRole("button", { name: "Add this store" }).click();
  await expect(page.getByText(/Monitoring has started/)).toBeVisible({ timeout: 60_000 }); await page.getByRole("link", { name: "Open the product" }).click();
  await expect(page.getByRole("link", { name: "fixture-hardware.com.au" })).toBeVisible();

  await page.getByLabel("Price in dollars").fill("240"); await page.getByRole("button", { name: "Add alert" }).click();
  await expect(page.getByText(/below \$240/i).first()).toBeVisible();

  await setPrice("fixture-tools.com.au", 22900); await makeDue(email);
  const alert = await mail(email, /Hammer drill/);
  expect(alert.Text).toContain("$229"); expect(alert.Text).toMatch(/fixture-tools/);
  // The way out works signed out, and only after a press.
  const out = /https?:\/\/\S+\/unsubscribe\S+/.exec(alert.Text)![0], visitor = await (await page.context().browser()!.newContext()).newPage(); await visitor.goto(out);
  const wants = async () => (await db.query(`select email_alerts from notification_preferences p join auth.users u on u.id = p.user_id where u.email = $1`, [email])).rows[0].email_alerts; expect(await wants()).toBe(true);
  await visitor.getByRole("button", { name: "Stop price alert emails" }).click(); await expect(visitor.getByRole("status")).toContainText("Done"); expect(await wants()).toBe(false);

  await page.goto("/dashboard");
  await expect(page.getByText("$249 to $229")).toBeVisible(); await expect(page.getByText("Monitoring", { exact: true }).first()).toBeVisible(); await shot("home"); await expect(page.getByRole("link", { name: /Notifications 1 unread/ })).toBeVisible();

  // The same low price again must not send a second message.
  const id = `select u.id from auth.users u where u.email = $1`;
  await makeDue(email);
  await expect.poll(async () => Number((await db.query(`select count(*) from monitoring_jobs j join product_listings l on l.id = j.listing_id where l.url like 'https://fixture-tools%' and j.kind <> 'preview' and j.status = 'succeeded'`)).rows[0].count), { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  expect((await db.query(`select 1 from alerts where user_id = (${id})`, [email])).rowCount).toBe(1);

  for (const [path, text] of [["/compare", "$40 difference"], ["/history?q=DHP486Z", "2 stores"], ["/alerts", "last sent"], ["/notifications", "Email sent"], ["/subscription", "free trial"]] as const) { await page.goto(path); await expect(page.getByText(text).first()).toBeVisible(); }
});

test("a store that refuses is never shown as monitored, and another store is offered", async ({ page }) => {
  test.setTimeout(240_000); const shot = shoot(page), buyer = await makeUser({ trial: true }), page2 = "https://fixture-closed.com.au/makita-dhp486z-18v-brushless-hammer-drill";
  await signIn(page, buyer.email); await expect(page).toHaveURL(/dashboard/); await page.getByLabel("Product link").fill(page2); await page.getByRole("button", { name: "Track price" }).click();
  await expect(page.getByText(/Automatic monitoring isn't available at/)).toBeVisible({ timeout: 60_000 }); await expect(page.getByText("Monitoring has started")).toHaveCount(0); await shot("unavailable");
  const visits = async () => Number((await db.query(`select count(*) as n from monitoring_jobs j join product_listings l on l.id = j.listing_id where l.url = $1 and j.kind in ('monitor', 'recheck')`, [page2])).rows[0].n), before = await visits(); await makeDue(buyer.email);
  await page.getByRole("link", { name: "Open the product" }).click(); await expect(page).toHaveURL(/products\//); await expect(page.getByText("Automatic monitoring unavailable", { exact: true }).first()).toBeVisible(); await expect(page.getByRole("button", { name: "Monitor here too" }).first()).toBeVisible(); await shot("alternatives");
  await page.getByRole("button", { name: "Monitor here too" }).first().click(); await expect(page.getByText("Monitoring", { exact: true }).first()).toBeVisible({ timeout: 30_000 }); await page.waitForTimeout(12_000); expect(await visits()).toBe(before);
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/dashboard"); await shot("home-phone"); await page.reload(); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
