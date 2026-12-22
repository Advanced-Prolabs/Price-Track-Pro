import { afterAll, describe, expect, it } from "vitest";
import { admin, anon, db, makeListing, makeUser, watch } from "./helpers";
afterAll(() => db.end());
const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];

describe("opting out", () => {
  it("works signed out, for one kind only, and is recorded", async () => {
    const u = await makeUser(), t = (await one(`select unsubscribe_token t from notification_preferences where user_id = $1`, u.id)).t;
    expect((await anon().rpc("unsubscribe", { p_token: t, p_kind: "email_alerts" })).data).toBe(true);
    expect(await one(`select email_alerts, email_reminders from notification_preferences where user_id = $1`, u.id)).toEqual({ email_alerts: false, email_reminders: true });
    expect(await one(`select purpose, granted, method from privacy_consents where user_id = $1`, u.id)).toEqual({ purpose: "email_alerts", granted: false, method: "message_link" });
    expect((await anon().rpc("unsubscribe", { p_token: crypto.randomUUID(), p_kind: "email_alerts" })).data).toBe(false); expect((await anon().rpc("unsubscribe", { p_token: t, p_kind: "is_admin" })).data).toBe(false);
  });
  it("by SMS reply can only come from our own server", async () => {
    const u = await makeUser(), phone = `+614${String(Date.now()).slice(-8)}`; await db.query(`update profiles set phone_e164 = $2, phone_verified_at = now() where id = $1`, [u.id, phone]); await db.query(`update notification_preferences set sms_alerts = true where user_id = $1`, [u.id]);
    expect((await u.client.rpc("sms_opt_out", { p_phone: phone })).error).toBeTruthy(); expect((await admin.rpc("sms_opt_out", { p_phone: phone })).error).toBeNull();
    expect((await one(`select sms_alerts from notification_preferences where user_id = $1`, u.id)).sms_alerts).toBe(false);
  });
});
it("asks again only when a new version requires it", async () => {
  const u = await makeUser(); expect((await u.client.rpc("legal_to_accept")).data).toEqual([]);
  await db.query(`insert into legal_documents (kind, version, status, requires_reacceptance) values ('terms', 'test-next', 'draft', true)`);
  try { expect((await u.client.rpc("legal_to_accept")).data).toEqual(["terms"]); await u.client.rpc("accept_legal"); expect((await u.client.rpc("legal_to_accept")).data).toEqual([]); }
  finally { await db.query(`delete from terms_acceptances where version = 'test-next'`); await db.query(`delete from legal_documents where version = 'test-next'`); }
});
it("checks only allowed stores when the owner chooses that", async () => {
  const u = await makeUser({ plan: "pro" }), l = await makeListing(); await watch(u.id, [l.listingId]); const queue = async () => { await db.query(`delete from monitoring_jobs`); await db.query(`update product_listings set next_check_at = now() where id = $1`, [l.listingId]); await db.query(`select private.enqueue_due_checks(500)`); return (await db.query(`select 1 from monitoring_jobs where listing_id = $1`, [l.listingId])).rowCount; };
  await db.query(`update retailer_access_policies set blocked_until = null where retailer_id = $1`, [l.retailerId]);
  await db.query(`update system_settings set value = 'true' where key = 'reviewed_stores_only'`);
  try { expect(await queue()).toBe(0); await db.query(`update retailer_access_policies set access = 'allowed' where retailer_id = $1`, [l.retailerId]); expect(await queue()).toBe(1); }
  finally { await db.query(`update system_settings set value = 'false' where key = 'reviewed_stores_only'`); await db.query(`update retailer_access_policies set access = 'unreviewed' where retailer_id = $1`, [l.retailerId]); }
  expect(await queue()).toBe(1);
});
it("exports everything we hold and clears what a deleted customer wrote", async () => {
  const u = await makeUser({ trial: true }); await u.client.from("support_requests").insert({ user_id: u.id, category: "question", subject: "My dog Rex", message: "Rex lives at 1 Test St" }); await db.query(`insert into notification_events (user_id, category, title, body, dedupe_key) values ($1, 'account', 'Hi', 'There', $2)`, [u.id, u.id]);
  const x = (await u.client.rpc("export_my_data")).data; expect(x.trial.status).toBe("active"); expect(x.trial.email_hash).toBeUndefined(); expect(x.notifications).toHaveLength(1); expect(x.support_requests).toHaveLength(1); expect(x.email).toBe(u.email);
  const id = x.support_requests[0].id; expect((await u.client.rpc("delete_my_account")).error).toBeNull(); expect(await one(`select user_id, subject, message from support_requests where id = $1`, id)).toEqual({ user_id: null, subject: "Removed", message: "Removed with the account" });
});
it("removes old records on time and keeps newer ones", async () => {
  const u = await makeUser(); for (const [k, age] of [["old", "14 months"], ["new", "12 months"]]) await db.query(`insert into notification_events (user_id, category, title, body, dedupe_key, created_at) values ($1, 'account', $2, 'x', $3, now() - $4::interval)`, [u.id, k, u.id + k, age]);
  await db.query(`select private.apply_retention()`); expect((await db.query(`select title from notification_events where user_id = $1`, [u.id])).rows).toEqual([{ title: "new" }]);
});
