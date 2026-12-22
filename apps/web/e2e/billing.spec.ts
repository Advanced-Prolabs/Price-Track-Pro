import { expect, test, type Page } from "@playwright/test";
import { makeUser } from "../../../tests/db/helpers";
import { db, mail, signIn } from "./support";

const fake = (path: string) => fetch(`http://127.0.0.1:8095/test/${path}`);
const start = async (page: Page, plan?: string) => { const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/); if (plan) { await page.goto(`/subscription/confirm?plan=${plan}`); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Continue to payment" }).click(); await page.getByRole("button", { name: "Pay", exact: true }).click(); await expect(page.getByText("Your plan has started")).toBeVisible(); } return u; };
test.beforeEach(async () => { await fake("bank?does=approve"); });

test("a customer subscribes, upgrades, moves down, cancels and changes their mind", async ({ page }) => {
  const u = await start(page); await page.goto("/subscription"); await page.getByRole("link", { name: "Choose Basic" }).click();
  await expect(page.getByText("Charged today")).toBeVisible(); await expect(page.getByText(/I agree to pay \$4\.99 today for the Basic plan, then \$4\.99 every month, including GST\. This is a subscription contract\. It renews automatically/)).toBeVisible();
  await page.getByRole("button", { name: "Continue to payment" }).click(); await expect(page).toHaveURL(/confirm/); // The box must be ticked first.
  await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Continue to payment" }).click();
  await expect(page.getByRole("heading", { name: "Test payment page" })).toBeVisible(); await expect(page.getByText(/I agree to pay \$4\.99/)).toBeVisible();
  await page.getByRole("link", { name: "Go back" }).click(); await expect(page.getByText("Nothing was charged")).toBeVisible();
  await page.goto("/subscription/confirm?plan=basic"); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Continue to payment" }).click(); await page.getByRole("button", { name: "Pay", exact: true }).click();
  await expect(page.getByText("Your plan has started")).toBeVisible(); await expect(page.getByText("You're on the Basic plan at $4.99 a month.")).toBeVisible(); await expect(page.getByText(/\$4\.99 \(GST \$0\.45\), paid/)).toBeVisible();
  expect((await mail(u.email, /Basic plan has started/)).Text).toContain("cancel at any time");

  await page.getByRole("link", { name: "Choose Premium" }).click(); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Pay $15 and change" }).click();
  await expect(page.getByText("Your plan has changed.")).toBeVisible(); await expect(page.getByText("You're on the Premium plan at $19.99 a month.")).toBeVisible();
  await page.getByRole("link", { name: "Choose Pro", exact: true }).click(); await expect(page.getByText("Nothing is charged today.")).toBeVisible(); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Change at renewal" }).click();
  await expect(page.getByText(/^Changes to Pro on/)).toBeVisible(); await page.getByRole("button", { name: "Keep Premium" }).click(); await expect(page.getByText("Your plan will carry on")).toBeVisible();

  page.once("dialog", (d) => void d.accept()); await page.getByRole("button", { name: "Cancel plan" }).click();
  await expect(page.getByText("Your plan is cancelled.")).toBeVisible(); await expect(page.getByText(/It keeps working until/)).toBeVisible(); await expect(page.getByRole("button", { name: "Cancel plan" })).toHaveCount(0);
  await page.getByRole("button", { name: "Keep Premium" }).click(); await expect(page.getByText(/^Renews on/)).toBeVisible();
});
test("a failed renewal can be paid, and a declined upgrade changes nothing", async ({ page }) => {
  const u = await start(page, "pro"), ref = (await db.query(`select provider_subscription_id r from subscriptions where user_id = $1`, [u.id])).rows[0].r;
  await fake("bank?does=decline"); await fake(`renew?sub=${ref}`); await page.goto("/subscription"); await expect(page.getByText(/Your last payment didn't go through\. Pay by/)).toBeVisible();
  await page.getByRole("link", { name: "Pay now" }).click(); await page.getByRole("button", { name: "Pay invoice" }).click(); await expect(page.getByText(/^Renews on/)).toBeVisible(); await expect(page.getByText("didn't go through")).toHaveCount(0);
  await page.getByRole("link", { name: "Choose Premium" }).click(); await page.getByRole("checkbox").check(); await page.getByRole("button", { name: /^Pay \$.* and change/ }).click(); await expect(page.getByRole("button", { name: "Pay invoice" })).toBeVisible();
  await page.goto("/subscription"); await expect(page.getByText("You're on the Pro plan")).toBeVisible();
  await page.getByRole("button", { name: "Update card" }).click(); await page.getByRole("link", { name: "Go back" }).click(); await expect(page).toHaveURL(/\/subscription$/);
});
test("shows a discount before the customer agrees, and fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 }); const code = `E2E${Date.now()}`; await db.query(`insert into coupons (code, percent_off, duration_months) values ($1, 20, 3)`, [code]);
  await start(page); await page.goto("/subscription/confirm?plan=pro"); await page.getByLabel("Discount code").fill("WRONG"); await page.getByRole("button", { name: "Apply" }).click(); await expect(page.getByText("isn't valid")).toBeVisible();
  await page.getByLabel("Discount code").fill(code); await page.getByRole("button", { name: "Apply" }).click(); await expect(page.getByText(/I agree to pay \$7\.99 today/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Continue to payment" }).click(); await page.getByRole("button", { name: "Pay", exact: true }).click(); await expect(page.getByText(/\$7\.99 \(GST/)).toBeVisible();
});
test("payment needs a sign-in", async ({ page }) => { await page.goto("/subscription/confirm?plan=pro"); await expect(page).toHaveURL(/\/login/); });
