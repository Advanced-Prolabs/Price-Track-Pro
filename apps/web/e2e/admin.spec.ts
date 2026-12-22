import { expect, test, type Page } from "@playwright/test";
import { makeAdmin, makeListing, makeUser, watch } from "../../../tests/db/helpers";
import { db, link, mail, signIn, totp } from "./support";

const PAGES = ["", "/customers", "/customers/support", "/customers/new", "/sign-in", "/subscriptions", "/billing", "/products", "/retailers", "/extraction", "/extraction/errors", "/extraction/prices", "/extraction/matches", "/browser", "/browser/stores", "/browser/reviews", "/browser/schedule", "/browser/readings", "/jobs", "/notifications", "/history", "/health", "/logs", "/logs/sign-ins", "/logs/changes", "/logs/database", "/logs/releases", "/search?q=kettle", "/security", "/configuration", "/legal"];
type Admin = Awaited<ReturnType<typeof makeAdmin>>; let owner: Admin, support: Admin;
async function enter(page: Page, a: Admin) {
  await signIn(page, a.email); await expect(page).toHaveURL(/\/mfa/); await page.getByLabel("Code").fill(totp(a.secret, Date.now() + 30_000)); await page.getByRole("button", { name: "Continue" }).click(); await expect(page).toHaveURL(/\/dashboard$/); await page.goto("/admin"); await expect(page.getByRole("heading", { level: 1, name: "Admin overview" })).toBeVisible();
}
/** Opens a folded action, fills it in and sends it. */
async function act(page: Page, open: string, send: string, fill: Record<string, string> = {}, scope = page.locator("main")) {
  const box = scope.locator("details").filter({ has: page.locator("summary", { hasText: new RegExp(`^${open}$`) }) }).first(); await box.locator("summary").first().click();
  for (const [k, v] of Object.entries({ ...fill, Reason: "Checked by the test" })) { const exact = box.getByLabel(k, { exact: true }), f = (await exact.count()) ? exact.first() : box.locator("label").filter({ hasText: new RegExp(`^${k}`) }).locator("input, select, textarea").first(); if (k === "Reason" && (await f.count()) === 0) continue; if ((await f.evaluate((e) => e.tagName)) === "SELECT") await f.selectOption(v); else if ((await f.getAttribute("type")) === "checkbox") await f.check(); else await f.fill(v); }
  await box.getByRole("button", { name: send, exact: true }).click();
}
const done = (page: Page, text: string | RegExp) => expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();

test.beforeAll(async () => { [owner, support] = await Promise.all([makeAdmin("super_admin"), makeAdmin("support")]); });

test("customers cannot see that the admin area exists", async ({ page }) => {
  const u = await makeUser({ trial: true }); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
  for (const p of ["/admin", "/admin/customers", `/admin/customers/${owner.id}`]) { await page.goto(p); await expect(page.getByText("Page not found")).toBeVisible(); await expect(page.getByText(owner.email)).toHaveCount(0); }
  expect((await page.request.get("/admin/security/export?from=2026-01-01&to=2026-02-01")).status()).toBe(404);
});
test("an administrator chooses two-step sign-in, and the owner can require it", async ({ page }) => {
  const u = await makeUser(); await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [u.id]); await signIn(page, u.email); await expect(page).toHaveURL(/dashboard/);
  await page.goto("/admin"); await expect(page.getByRole("heading", { level: 1, name: "Admin overview" })).toBeVisible(); await expect(page.getByText("Only a password protects your administrator account")).toBeVisible(); if (process.env.SHOTS) { await page.setViewportSize({ width: 2560, height: 1000 }); await page.screenshot({ path: `${process.env.SHOTS}/wide.png` }); await page.setViewportSize({ width: 1360, height: 900 }); }
  await page.getByRole("link", { name: "Turn it on" }).click(); await page.getByRole("button", { name: "Set up two-step sign-in" }).click(); const secret = (await page.getByTestId("mfa-secret").textContent())!; await page.getByLabel("6-digit code").fill(totp(secret, Date.now() - 30_000)); await page.getByRole("button", { name: "Turn on", exact: true }).click(); await expect(page.getByText("Two-step sign-in is on.")).toBeVisible();
  await page.goto("/admin"); await expect(page.getByText("Only a password protects")).toHaveCount(0); await page.context().clearCookies(); await signIn(page, u.email); await expect(page).toHaveURL(/\/mfa/); await page.goto("/admin"); await expect(page).toHaveURL(/\/mfa/); await page.getByLabel("Code").fill(totp(secret)); await page.getByRole("button", { name: "Continue" }).click(); await expect(page).toHaveURL(/:3000\/(admin|dashboard)$/);
  await page.goto("/admin/sign-in"); await page.getByRole("button", { name: "Turn off two-step sign-in" }).click(); await page.getByLabel(/^Code from your app/).fill("000000"); await page.getByRole("button", { name: "Turn off", exact: true }).click(); await expect(page.getByRole("main").getByRole("alert")).toContainText("isn't right"); await page.getByLabel(/^Code from your app/).fill(totp(secret, Date.now() + 30_000)); await page.getByRole("button", { name: "Turn off", exact: true }).click(); await expect(page.getByRole("button", { name: "Set up two-step sign-in" })).toBeVisible();
  await page.goto("/admin/customers"); await expect(page.getByRole("heading", { level: 1, name: "Customers" })).toBeVisible();
  await db.query(`update system_settings set value = 'true' where key = 'admin_requires_mfa'`);
  try { await page.goto("/admin"); await expect(page.getByText("One step left to open the admin area")).toBeVisible(); await expect(page.getByText("Billing, locked until")).toBeVisible(); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/locked.png` }); } finally { await db.query(`update system_settings set value = 'false' where key = 'admin_requires_mfa'`); }
});
test("the owner adds a user with a password and no plan, who then signs in", async ({ page, browser }) => {
  const email = `byhand${Date.now()}@example.test`; await enter(page, owner); await page.getByRole("link", { name: "Add user" }).click(); await expect(page.getByRole("heading", { level: 1, name: "Add a user" })).toBeVisible();
  await page.getByLabel("Email address").fill(owner.email); await page.getByLabel(/^Name/).fill("Sam Byhand"); await page.getByRole("button", { name: "Generate" }).click(); const password = await page.getByLabel(/^Password/).inputValue(); expect(password).toMatch(/^\w{4}(-\w{4}){3}$/);
  await page.getByLabel(/^Give them a plan/).check(); await expect(page.getByLabel("Last day")).toBeVisible(); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/add-user.png`, fullPage: true }); await page.getByLabel(/^No plan needed/).check(); await expect(page.getByLabel("Last day")).toBeHidden();
  await page.getByRole("button", { name: "Add user" }).click(); await expect(page.getByRole("main").getByRole("alert")).toContainText("Another account uses that email address"); await page.getByLabel("Email address").fill(email); await page.getByRole("button", { name: "Add user" }).click();
  await expect(page.getByText("The account is ready.")).toBeVisible(); await expect(page.getByText("No plan needed").first()).toBeVisible(); await page.goto("/admin/customers?plan=exempt"); await expect(page.getByRole("link", { name: "Sam Byhand" }).first()).toBeVisible();
  const own = await browser.newContext({ baseURL: "http://127.0.0.1:3000" }), p2 = await own.newPage(); await signIn(p2, email, password); await expect(p2).toHaveURL(/\/reset/); await p2.getByLabel("New password").fill("my-own-horse-12"); await p2.getByRole("button", { name: /password/i }).click(); await expect(p2).toHaveURL(/\/accept/); await p2.getByRole("checkbox").first().check(); await p2.getByRole("main").getByRole("button").first().click(); await expect(p2).toHaveURL(/\/dashboard/); await expect(p2.getByText("Free use, no plan needed").first()).toBeVisible(); await p2.goto("/admin"); await expect(p2.getByText("Page not found")).toBeVisible(); await own.close();
});
test("support staff handle a customer and see only their own areas", async ({ page }) => {
  const c = await makeUser({ trial: true }); await db.query(`insert into support_requests (user_id, category, subject, message) values ($1, 'complaint', 'Alert came late', 'My alert arrived a day late.')`, [c.id]); await db.query(`update profiles set display_name = 'Casey Late' where id = $1`, [c.id]);
  await enter(page, support); const nav = page.getByRole("navigation", { name: "Administration" }); await expect(nav.getByRole("link", { name: "Customers" })).toBeVisible(); await expect(nav.getByRole("link", { name: "Billing" })).toHaveCount(0);
  await page.goto("/admin/billing"); await expect(page.getByText("Your role doesn't include this page")).toBeVisible(); expect((await page.request.get("/admin/billing/export?from=2026-01-01&to=2026-02-01")).status()).toBe(403);
  await page.goto(`/admin/customers?q=${encodeURIComponent(c.email)}`); await expect(page.getByText(c.email)).toHaveCount(0); await page.getByRole("link", { name: "Casey Late" }).click(); await expect(page.getByText(c.email).first()).toBeVisible();
  await act(page, "Extend trial", "Extend trial", { Days: "10" }); await done(page, "Trial updated."); expect((await db.query(`select round(extract(epoch from ends_at - now()) / 86400)::int as d from trial_records where user_id = $1`, [c.id])).rows[0].d).toBe(40);
  await act(page, "Suspend account", "Suspend"); await done(page, "Account suspended."); await expect(page.getByText("Suspended: Checked by the test")).toBeVisible(); await act(page, "Reinstate account", "Reinstate"); await done(page, "Account reinstated.");
  await act(page, "Send password reset", "Send link"); await done(page, "The reset link is on its way.");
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
  await page.goto("/admin/configuration"); await expect(page.getByText(/Require two-step sign-in for every administrator/)).toBeVisible();
  await page.goto("/admin/security?area=price"); await expect(page.getByRole("cell", { name: /Price reject/ }).first()).toBeVisible(); await page.goto("/admin/security?area=retailer"); await page.locator("details").filter({ hasText: /Min delay seconds: 10 to 20/ }).first().locator("summary").click(); await expect(page.getByText(/Min delay seconds: 10 to 20/).first()).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download CSV" }).click()]); expect(file.suggestedFilename()).toMatch(/^audit-log-.*\.csv$/);
  await db.query(`update retailer_access_policies set min_delay_seconds = 10 where retailer_id = $1`, [l.retailerId]);
});
test("the owner locks an account, forces a new password and two-step sign-in, sets an end date and deletes it", async ({ page, browser }) => {
  const c = await makeUser({ plan: "pro" }); await watch(c.id, [(await makeListing()).listingId]); await enter(page, owner); await page.goto(`/admin/customers/${c.id}`);
  const own = await browser.newContext({ baseURL: "http://127.0.0.1:3000" }), p2 = await own.newPage();
  await act(page, "Lock account", "Lock"); await done(page, "Account locked."); await signIn(p2, c.email); await expect(p2.getByRole("alert").first()).toBeVisible(); await expect(p2).toHaveURL(/login/);
  await act(page, "Unlock account", "Unlock"); await done(page, "Account unlocked."); await act(page, "Require a new password", "Require it"); await done(page, "They will choose a new password"); await act(page, "Require two-step sign-in", "Require it"); await done(page, "Two-step sign-in is now required.");
  await signIn(p2, c.email); await expect(p2).toHaveURL(/\/reset/); await p2.getByLabel("New password").fill("another-horse-10"); await p2.getByRole("button", { name: /password/i }).click();
  await expect(p2).toHaveURL(/\/two-step/); await p2.goto("/products"); await expect(p2).toHaveURL(/\/two-step/); await expect(p2.getByRole("heading", { name: "Set up two-step sign-in" })).toBeVisible(); if (process.env.SHOTS) await p2.screenshot({ path: `${process.env.SHOTS}/two-step.png`, fullPage: true });
  await page.reload(); await act(page, "Make two-step optional", "Make optional"); await done(page, "Two-step sign-in is optional again."); await p2.goto("/dashboard"); await expect(p2).toHaveURL(/\/dashboard/);
  await act(page, "Set an end date", "Save", { "Last day": new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10) }); await done(page, "End date saved."); await expect(page.getByText("No end date", { exact: true })).toHaveCount(0);
  await db.query(`update profiles set access_ends_at = now() - interval '1 minute' where id = $1`, [c.id]); await p2.goto("/dashboard"); await expect(p2.getByText(/Your access ended on/)).toBeVisible();
  await act(page, "Change name", "Save", { Name: "Robin Renamed" }); await done(page, "Name saved."); await expect(page.getByRole("heading", { level: 1, name: "Robin Renamed" })).toBeVisible();
  await act(page, "Pause", "Pause tracking"); await done(page, "Tracking paused.");
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/access.png`, fullPage: true });
  await act(page, "Delete account", "Delete for good", { "Type their email address to confirm": "wrong@example.test" }); await expect(page.getByRole("main").getByRole("alert").filter({ hasText: "isn't the email address" })).toBeVisible();
  await page.getByLabel("Type their email address to confirm").fill(c.email); await page.getByRole("button", { name: "Delete for good" }).click(); await expect(page.getByText("The account was deleted.")).toBeVisible(); await own.close();
});
test("the owner uses the app free, with no plan or limits", async ({ page }) => {
  const a = await makeAdmin("super_admin"); await enter(page, a); await page.goto("/subscription"); await expect(page.getByText("you use everything free, with no plan and no limits")).toBeVisible(); await expect(page.getByRole("link", { name: /^Choose/ })).toHaveCount(0); await expect(page.getByText(/online payment/i)).toHaveCount(0);
  await page.goto("/subscription/confirm?plan=basic"); await expect(page).toHaveURL(/\/subscription$/); await page.goto("/products"); await expect(page.getByText("0 active, with no limit.")).toBeVisible(); await expect(page.getByText("Owner, no limits").first()).toBeVisible(); await expect(page.getByText(/don't have an active plan/)).toHaveCount(0);
  if (process.env.SHOTS) { await page.goto("/subscription"); await page.screenshot({ path: `${process.env.SHOTS}/owner-plan.png`, fullPage: true }); }
});
test("the owner searches, switches trials off and on, and reads the logs", async ({ page }) => {
  const name = `Findable ${Date.now()}`, broken = `Broken ${Math.random().toString(36).replace(/[^a-z]/g, "")}`, l = await makeListing({ name, retailer: "Bing Lee" }); await db.query(`insert into monitoring_jobs (kind, listing_id, retailer_id, status, attempts, last_error, finished_at) values ('monitor', $1, $2, 'dead', 3, 'no_price', now())`, [l.listingId, l.retailerId]);
  await db.query(`insert into app_logs (source, level, message, place) values ('website', 'error', $1, 'GET /products')`, [broken]); await enter(page, owner);
  await page.keyboard.press("/"); await expect(page.getByLabel("Search everything")).toBeFocused(); await page.keyboard.type(name); await page.keyboard.press("Enter"); await expect(page.getByRole("link", { name })).toBeVisible();
  await page.goto("/admin"); await expect(page.getByRole("heading", { name: "App status" })).toBeVisible(); const row = page.locator("div").filter({ hasText: /^New free trials: O/ }).last(); await expect(row).toBeVisible();
  const box = page.locator("div.flex-wrap").filter({ hasText: "New free trials:" }).last(); await act(page, "Turn off", "Turn off", {}, box); await done(page, /./); await expect(page.getByText("New free trials: Off")).toBeVisible(); await act(page, "Turn on", "Turn on", {}, box); await expect(page.getByText("New free trials: On")).toBeVisible();
  await page.goto("/admin/logs?q=Broken"); await expect(page.getByText(broken)).toBeVisible(); await page.goto("/admin/logs/sign-ins"); await expect(page.getByRole("cell", { name: "Signed in" }).first()).toBeVisible();
  await page.goto("/admin/logs/changes?table=system_settings"); await expect(page.getByText(/Changed: System settings/).first()).toBeVisible(); await expect(page.getByText("trials_enabled").first()).toBeVisible();
  await page.goto("/admin/extraction/errors"); const failed = page.getByRole("row").filter({ hasText: name }); await expect(failed.getByText(/No price/)).toBeVisible(); await act(page, "Check again", "Queue check", {}, failed); await done(page, "New check queued.");
});
test("the owner studies a store, approves its rules, and settles an unclear price in the visible browser", async ({ page }) => {
  test.setTimeout(240_000); const domain = "fixture-lamps.com.au", shot = async (n: string) => { if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${n}.png`, fullPage: true }); };
  await enter(page, owner); await page.goto("/admin/browser/stores"); await act(page, "Study a store", "Study it", { "Address of one product page": `https://${domain}/products/1` }); await done(page, "The store will be studied"); const id = (await db.query(`select retailer_id from retailer_domains where domain = $1`, [domain])).rows[0].retailer_id; await db.query(`update retailer_access_policies set min_delay_seconds = 1 where retailer_id = $1`, [id]);
  await expect(async () => { await page.goto(`/admin/browser/stores/${id}`); await expect(page.getByRole("heading", { name: "Version 1" })).toBeVisible({ timeout: 1500 }); }).toPass({ timeout: 60_000 }); await expect(page.getByText("Price found at span.lamp-amount").first()).toBeVisible();
  await act(page, "Test on more pages", "Start tests", { "Product addresses, one on each line": [2, 3, 4].map((n) => `https://${domain}/products/${n}`).join("\n") }); await done(page, "3 tests queued.");
  await expect(async () => { await page.reload(); await expect(page.getByText("3 passed, 0 failed.")).toBeVisible({ timeout: 1500 }); }).toPass({ timeout: 60_000 }); await shot("store-tested"); await act(page, "Approve and use", "Approve and use"); await done(page, "This version is now in use."); await expect(page.getByText(/Version 1, approved/)).toBeVisible();
  // A tracked page with two prices. The tracker asks for a person.
  const c = await makeUser({ plan: "pro" }), l = (await db.query(`insert into product_listings (retailer_id, url, title, match_status, next_check_at) values ($1, $2, 'Acme Desk Lamp DL9', 'matched', now()) returning id`, [id, `https://${domain}/unclear`])).rows[0].id; await watch(c.id, [l]);
  const row = page.getByRole("row").filter({ hasText: "Acme Desk Lamp DL9" }); await expect(async () => { await page.goto("/admin/browser/reviews"); await expect(row).toBeVisible({ timeout: 1500 }); }).toPass({ timeout: 90_000 }); await shot("reviews"); await row.getByRole("link").first().click(); await expect(page.getByRole("heading", { name: "What you can do" })).toBeVisible(); await expect(page.getByAltText("The page as our browser saw it").first()).toBeVisible(); await shot("review");
  await act(page, "Open in the visible browser", "Open browser"); await expect(page).toHaveURL(/browser\/session/); const view = page.getByRole("button", { name: /^The page\. Choose/ }), idle = () => expect(page.getByText("Working…")).toHaveCount(0, { timeout: 30_000 }); await expect(view).toBeVisible({ timeout: 60_000 }); await idle(); await shot("operator-open");
  const at = async (y: number) => { const b = (await view.boundingBox())!; await page.mouse.click(b.x + (70 / 1366) * b.width, b.y + (y / 900) * b.height); };
  await at(240); await expect(page.getByText("You pointed at $279.")).toBeVisible({ timeout: 30_000 }); await expect(page.getByLabel("The right price")).toHaveValue("279.00"); await idle(); await shot("operator-picked");
  await page.getByRole("button", { name: "Click the page" }).click(); await at(345); await expect(page.getByText(/Buttons for buying, signing in or sending details are switched off/)).toBeVisible({ timeout: 30_000 }); await idle();
  await page.getByLabel("Reason").fill("The lower of the two is an old price"); await page.getByRole("button", { name: "Save what I saw" }).click(); await done(page, "Saved. The page is now a test page"); await page.getByRole("button", { name: "Close", exact: true }).click(); await expect(page.getByText("You closed this browser.")).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await db.query(`select current_cents from product_listings where id = $1`, [l])).rows[0].current_cents, { timeout: 60_000 }).toBe(27900); expect((await db.query(`select method, reviewed_by from price_observations where listing_id = $1 and status = 'confirmed'`, [l])).rows).toEqual([{ method: "human", reviewed_by: owner.id }]);
  await expect.poll(async () => (await db.query(`select config->'selectors'->0->>'css' as css from retailer_adapter_versions where retailer_id = $1 and origin = 'operator'`, [id])).rows[0]?.css, { timeout: 60_000 }).toBe("p.beta");
  await page.goto("/admin/browser"); await expect(page.getByText("Running", { exact: true }).first()).toBeVisible(); await shot("browser-overview"); await page.goto("/admin/browser/stores"); await shot("stores"); await page.goto("/admin/browser/schedule"); await shot("schedule"); await page.goto("/admin/browser/readings"); await page.getByText("Show the evidence").first().click(); await shot("readings"); await page.goto("/admin/security?area=browser"); await expect(page.getByRole("cell", { name: /Browser open/ }).first()).toBeVisible();
});
test("the owner refunds an invoice, cancels a plan, and prices and coupons reach the payment provider", async ({ page, browser }) => {
  const c = await makeUser({ trial: true }), own = await browser.newContext({ baseURL: "http://127.0.0.1:3000" }), shop = await own.newPage(); await signIn(shop, c.email); await expect(shop).toHaveURL(/dashboard/);
  await shop.goto("/subscription/confirm?plan=basic"); await shop.getByRole("checkbox").check(); await shop.getByRole("button", { name: "Continue to payment" }).click(); await shop.getByRole("button", { name: "Pay", exact: true }).click(); await expect(shop.getByText("Your plan has started")).toBeVisible();
  await enter(page, owner); await page.goto(`/admin/customers/${c.id}`);
  await act(page, "Refund", "Refund now", { "Amount in dollars": "50" }); await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/refund-open.png`, fullPage: true });
  await page.reload(); await act(page, "Refund", "Refund now", { "Amount in dollars": "2.00" }); await done(page, "Refund sent."); const invoice = async () => (await db.query(`select status, refunded_cents from invoices where user_id = $1`, [c.id])).rows[0];
  await expect.poll(invoice).toEqual({ status: "partially_refunded", refunded_cents: 200 }); await page.reload(); await expect(page.getByRole("cell", { name: /^\$2(\.00)?$/ })).toBeVisible();
  await act(page, "Cancel paid plan", "Cancel plan", { When: "end" }); await done(page, "Cancellation sent."); await expect.poll(async () => (await db.query(`select cancel_at_period_end as c from subscriptions where user_id = $1 and source = 'provider'`, [c.id])).rows[0].c).toBe(true);
  await shop.goto("/subscription"); await expect(shop.getByText(/It keeps working until/)).toBeVisible(); await own.close();
  const code = `t${Date.now()}`, priceId = async () => (await db.query(`select provider_price_id as p from subscription_plans where code = $1`, [code])).rows[0]?.p as string; await page.goto("/admin/subscriptions");
  await act(page, "Add a plan", "Add plan", { Name: `Plan ${code}`, Code: code, "Price in dollars, including GST": "7.50", Products: "5", "Stores for each product": "3" }); await done(page, "Plan saved."); const first = await priceId(); expect(first).toBeTruthy();
  await act(page, "Edit", "Save plan", { "Price in dollars, including GST": "8.50" }, page.locator("section.rounded-xl").filter({ hasText: `Plan ${code}` }).last()); await expect.poll(priceId).not.toBe(first);
  await act(page, "Create a coupon", "Create coupon", { Code: code.toUpperCase(), "Discount type": "percent", Discount: "15" }); await done(page, "Coupon created."); expect((await db.query(`select provider_coupon_id as p from coupons where code = $1`, [code.toUpperCase()])).rows[0].p).toBeTruthy();
});
test("the owner replaces the made-up business details", async ({ page }) => {
  // Plans left by the database tests are unknown to this stand-in for the payment provider, so the GST change would rightly report them as not updated.
  await db.query(`update subscriptions set status = 'cancelled' where source = 'provider' and status in ('active', 'past_due', 'incomplete')`);
  await enter(page, owner); await expect(page.getByText("Made-up business details")).toBeVisible(); await page.goto("/admin/legal");
  await act(page, "Publish a version", "Publish version", { Version: "9.9", "Lawyer who approved it": "A Lawyer", "The matching text is live": "" }); await expect(page.getByRole("main").getByRole("alert")).toContainText("still made up");
  await page.goto("/admin/configuration"); await expect(page.getByText("Made up", { exact: true })).toHaveCount(5); const real = { "Legal name": "Test Trading", Address: "2 Test Road, Testville VIC 3000", "State whose law applies": "Victoria", "Contact email": "hello@business.test.au" };
  try {
    await act(page, "Edit business details", "Save details", { ...real, ABN: "51 824 753 557" }); await expect(page.getByRole("main").getByRole("alert")).toContainText("ABN isn't valid"); await expect(page.getByLabel("Legal name")).toHaveValue("Test Trading");
    await page.locator("input[name=abn]").fill("51 824 753 556"); await page.getByLabel("Registered for GST").check(); if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/business-open.png` }); await page.getByRole("button", { name: "Save details" }).click();
    await done(page, "Business details saved."); await expect(page.getByText("Made up", { exact: true })).toHaveCount(0); await expect(page.getByText("51 824 753 556", { exact: true })).toBeVisible();
    await act(page, "Send GST setting again", "Send again"); await done(page, "GST setting sent.");
    await page.goto("/admin/security?area=business"); await expect(page.getByRole("cell", { name: /Business update/ }).first()).toBeVisible();
  } finally {
    await db.query(`update business_profile set legal_name = 'Placeholder Business Name', abn = '00000000000', address = '1 Placeholder Street, Sampletown NSW 0000', state = 'New South Wales', contact_email = 'contact@example.com', gst_registered = false`); await db.query(`update system_settings set value = '""' where key in ('business_name', 'business_contact')`);
  }
});
for (const [name, size] of [["desktop", { width: 1360, height: 900 }], ["phone", { width: 375, height: 800 }]] as const) test(`every admin page fits a ${name} and loads without errors`, async ({ page }) => {
  await page.setViewportSize(size); const a = await makeAdmin("super_admin"), errors: string[] = []; await enter(page, a); page.on("console", (m) => { if (m.type() === "error") errors.push(`${page.url()}: ${m.text()}`); });
  const l = await makeListing({ name: "Page check" }), job = (await db.query(`insert into monitoring_jobs (kind, listing_id, retailer_id, status, last_error, finished_at) values ('monitor', $1, $2, 'failed', 'no_price', now()) returning id`, [l.listingId, l.retailerId])).rows[0].id;
  for (const p of [...PAGES, `/customers/${a.id}`, `/products/${l.productId}`, `/retailers/${l.retailerId}`, `/jobs/${job}`, `/browser/stores/${l.retailerId}`]) {
    await page.goto(`/admin${p}`); await expect(page.getByRole("heading", { level: 1 }), p).toHaveCount(1); await expect(page.getByText("This page didn't load"), p).toHaveCount(0); expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${p} is too wide`).toBeLessThanOrEqual(0);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}${p.replace(/[0-9a-f-]{36}/, "x").replace(/\//g, "-") || "-home"}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});
