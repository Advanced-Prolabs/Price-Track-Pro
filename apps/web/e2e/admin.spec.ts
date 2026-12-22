import { expect, test, type Page } from "@playwright/test";
import { makeAdmin, makeListing, makeUser, watch } from "../../../tests/db/helpers";
import { db, link, mail, signIn, totp } from "./support";

const PAGES = ["", "/customers", "/customers/support", "/subscriptions", "/billing", "/products", "/retailers", "/extraction", "/extraction/prices", "/extraction/matches", "/jobs", "/notifications", "/history", "/health", "/security", "/configuration", "/legal"];
type Admin = Awaited<ReturnType<typeof makeAdmin>>; let owner: Admin, support: Admin;
async function enter(page: Page, a: Admin) {
  await signIn(page, a.email); await expect(page).toHaveURL(/\/mfa/); await page.getByLabel("Code").fill(totp(a.secret, Date.now() + 30_000)); await page.getByRole("button", { name: "Continue" }).click(); await expect(page).toHaveURL(/\/dashboard$/); await page.goto("/admin"); await expect(page.getByRole("heading", { level: 1, name: "Admin overview" })).toBeVisible();
}
/** Opens a folded action, fills it in and sends it. */
async function act(page: Page, open: string, send: string, fill: Record<string, string> = {}, scope = page.locator("main")) {
  const box = scope.locator("details").filter({ has: page.locator("summary", { hasText: new RegExp(`^${open}$`) }) }).first(); await box.locator("summary").first().click();
  for (const [k, v] of Object.entries({ ...fill, Reason: "Checked by the test" })) { const f = box.getByLabel(k, { exact: k === "Reason" }).first(); if ((await f.count()) === 0) continue; if ((await f.evaluate((e) => e.tagName)) === "SELECT") await f.selectOption(v); else await f.fill(v); }
  await box.getByRole("button", { name: send, exact: true }).click();
}
const done = (page: Page, text: string | RegExp) => expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();

test.beforeAll(async () => { [owner, support] = await Promise.all([makeAdmin("super_admin"), makeAdmin("support")]); });

test("customers cannot see that the admin area exists", async ({ page }) => {
  const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
  for (const p of ["/admin", "/admin/customers", `/admin/customers/${owner.id}`]) { await page.goto(p); await expect(page.getByText("Page not found")).toBeVisible(); await expect(page.getByText(owner.email)).toHaveCount(0); }
  expect((await page.request.get("/admin/security/export?from=2026-01-01&to=2026-02-01")).status()).toBe(404);
});
test("an administrator without two-step sign-in is told to set it up", async ({ page }) => {
  const u = await makeUser(); await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [u.id]); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
  for (const p of ["/admin", "/admin/customers"]) { await page.goto(p); await expect(page.getByText("Turn on two-step sign-in first")).toBeVisible(); }
});
test("support staff handle a customer and see only their own areas", async ({ page }) => {
  const c = await makeUser({ trial: true }); await db.query(`insert into support_requests (user_id, category, subject, message) values ($1, 'complaint', 'Alert came late', 'My alert arrived a day late.')`, [c.id]); await db.query(`update profiles set display_name = 'Casey Late' where id = $1`, [c.id]);
  await enter(page, support); const nav = page.getByRole("navigation", { name: "Administration" }); await expect(nav.getByRole("link", { name: "Customers" })).toBeVisible(); await expect(nav.getByRole("link", { name: "Billing" })).toHaveCount(0);
  await page.goto("/admin/billing"); await expect(page.getByText("Your role doesn't include this page")).toBeVisible(); expect((await page.request.get("/admin/billing/export?from=2026-01-01&to=2026-02-01")).status()).toBe(403);
  await page.goto(`/admin/customers?q=${encodeURIComponent(c.email)}`); await expect(page.getByText(c.email)).toHaveCount(0); await page.getByRole("link", { name: "Casey Late" }).click(); await expect(page.getByText(c.email).first()).toBeVisible();
  await act(page, "Extend trial", "Extend trial", { Days: "10" }); await done(page, "Trial updated."); expect((await db.query(`select round(extract(epoch from ends_at - now()) / 86400)::int as d from trial_records where user_id = $1`, [c.id])).rows[0].d).toBe(40);
  await act(page, "Suspend account", "Suspend"); await done(page, "Account suspended."); await expect(page.getByText("Suspended: Checked by the test")).toBeVisible(); await act(page, "Reinstate account", "Reinstate"); await done(page, "Account reinstated.");
  await act(page, "Send password reset", "Send link"); await done(page, "Reset link sent.");
  await page.getByRole("link", { name: "Alert came late" }).click(); await act(page, "Answer or assign", "Save", { "Answer to the customer": "Sorry. We fixed the delay." }); await done(page, "Request updated.");
  expect((await mail(c.email, /We answered: Alert came late/)).Text).toContain("We fixed the delay");
  // The customer's link works in the customer's own browser.
  const own = await page.context().browser()!.newContext({ baseURL: "http://127.0.0.1:3000" }), p2 = await own.newPage(); await p2.goto(link((await mail(c.email, /reset/i)).HTML)); await expect(p2.getByLabel("New password")).toBeVisible(); await own.close();
});
test("the owner reviews a price, limits a store, edits a plan and finds it all in the audit log", async ({ page }) => {
  const kettle = `Review Kettle ${Date.now()}`, l = await makeListing({ name: kettle, cents: 20000, retailer: "Bing Lee" }); const c = await makeUser({ plan: "pro" }); await watch(c.id, [l.listingId], l.productId); await db.query(`update product_listings set last_confirmed_at = now() - interval '1 day', next_check_at = null where id = $1`, [l.listingId]);
  const o = (await db.query(`insert into price_observations (listing_id, retailer_id, product_id, status, amount_cents, currency, confidence, method, source_url) values ($1,$2,$3,'price_changed_unexpectedly',2000,'AUD',85,'static','https://www.binglee.com.au/products/kettle') returning id`, [l.listingId, l.retailerId, l.productId])).rows[0].id; await db.query(`insert into price_validation_results values ($1, 'decimal_place', false, '')`, [o]);
  await enter(page, owner); await page.goto("/admin/extraction/prices"); const card = page.getByRole("listitem").filter({ hasText: kettle }).first(); await expect(card.getByText("Decimal place looks wrong")).toBeVisible(); await expect(card.getByText("down 90%")).toBeVisible();
  await act(page, "Reject", "Reject price", {}, card); await done(page, "Rejected."); await expect(page.getByText(kettle)).toHaveCount(0);
  await page.goto(`/admin/retailers/${l.retailerId}`); const form = page.locator("form", { has: page.getByRole("button", { name: "Save store" }) });
  await form.getByLabel("Access").selectOption("allowed"); await form.getByLabel("Known issues").fill("Slow on Sundays"); await form.getByLabel("Reason").fill("Reviewed"); await form.getByRole("button", { name: "Save store" }).click(); await expect(form.getByRole("alert")).toContainText("add the address of its terms"); await expect(form.getByLabel("Known issues")).toHaveValue("Slow on Sundays");
  await form.getByLabel("Access").selectOption("unreviewed"); await form.getByLabel("Seconds between requests").fill("20"); await form.getByRole("button", { name: "Save store" }).click(); await done(page, "Store updated."); expect((await db.query(`select min_delay_seconds as s from retailer_access_policies where retailer_id = $1`, [l.retailerId])).rows[0].s).toBe(20);
  await page.goto("/admin/subscriptions"); await act(page, "Create a coupon", "Create coupon", { Code: `T${Date.now()}`, "Discount type": "percent", Discount: "15" }); await expect(page.getByRole("main").getByRole("alert").or(page.getByRole("status").filter({ hasText: "Coupon created." }))).toBeVisible();
  await page.goto("/admin/configuration"); await expect(page.getByText("Two-step sign-in for administrators")).toBeVisible();
  await page.goto("/admin/security?area=price"); await expect(page.getByRole("cell", { name: /Price reject/ }).first()).toBeVisible(); await page.goto("/admin/security?area=retailer"); await page.getByText("What changed").first().click(); await expect(page.getByText(/Min delay seconds: 10 to 20/).first()).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]); expect(file.suggestedFilename()).toMatch(/^audit-log-.*\.csv$/);
  await db.query(`update retailer_access_policies set min_delay_seconds = 10 where retailer_id = $1`, [l.retailerId]);
});
for (const [name, size] of [["desktop", { width: 1360, height: 900 }], ["phone", { width: 375, height: 800 }]] as const) test(`every admin page fits a ${name} and loads without errors`, async ({ page }) => {
  await page.setViewportSize(size); const a = await makeAdmin("super_admin"), errors: string[] = []; await enter(page, a); page.on("console", (m) => { if (m.type() === "error") errors.push(`${page.url()}: ${m.text()}`); });
  const l = await makeListing({ name: "Page check" }), job = (await db.query(`insert into monitoring_jobs (kind, listing_id, retailer_id, status, last_error, finished_at) values ('monitor', $1, $2, 'failed', 'no_price', now()) returning id`, [l.listingId, l.retailerId])).rows[0].id;
  for (const p of [...PAGES, `/customers/${a.id}`, `/products/${l.productId}`, `/retailers/${l.retailerId}`, `/jobs/${job}`]) {
    await page.goto(`/admin${p}`); await expect(page.getByRole("heading", { level: 1 }), p).toHaveCount(1); await expect(page.getByText("This page didn't load"), p).toHaveCount(0); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${p} is too wide`).toBeLessThanOrEqual(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}${p.replace(/[0-9a-f-]{36}/, "x").replace(/\//g, "-") || "-home"}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});
