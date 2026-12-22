import { expect, type Page } from "@playwright/test";
import { db } from "../../../tests/db/helpers";
export { db, totp } from "../../../tests/db/helpers";
const MAIL = "http://127.0.0.1:54324";
export const PASSWORD = "correct-horse-9";
/** Waits for a message in the local mailbox. */
export async function mail(to: string, subject: RegExp): Promise<{ Subject: string; Text: string; HTML: string }> {
  let found: { ID: string } | undefined;
  await expect.poll(async () => { const r = await (await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`)).json() as { messages: { ID: string; Subject: string }[] }; found = r.messages.find((m) => subject.test(m.Subject)); return !!found; }, { timeout: 60_000, message: `email to ${to} matching ${subject}` }).toBe(true);
  return (await fetch(`${MAIL}/api/v1/message/${found!.ID}`)).json() as never;
}
export const link = (html: string) => /href="([^"]+)"/.exec(html)![1]!.replace(/&(amp|#38);/g, "&");
export const setPrice = (host: string, cents: number) => fetch(`http://127.0.0.1:8099/set?host=${host}&cents=${cents}`);
export async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto("/login"); await page.getByLabel("Email address").fill(email); await page.getByLabel("Password").fill(password); await page.getByRole("button", { name: "Sign in" }).click();
}
/** Pretends the waiting time has passed, so the scheduler picks the pages up on its next round. */
export const makeDue = (email: string) => db.query(`update product_listings set next_check_at = now(), last_checked_at = last_checked_at - interval '1 day' where id in (select ml.listing_id from monitored_listings ml join monitored_products m on m.id = ml.monitored_product_id join auth.users u on u.id = m.user_id where u.email = $1)`, [email]);
