import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { admin, anon, db, makeListing, makeUser, watch, totp } from "./helpers";

type U = Awaited<ReturnType<typeof makeUser>>;
let alice: U, bob: U, monitor: string, listing: Awaited<ReturnType<typeof makeListing>>;
beforeAll(async () => {
  alice = await makeUser({ plan: "pro" }); bob = await makeUser({ trial: true });
  listing = await makeListing();
  monitor = await watch(alice.id, [listing.listingId], listing.productId);
  await db.query(`insert into monitoring_rules (monitored_product_id, type, threshold_cents) values ($1, 'price_below', 5000)`, [monitor]);
  await db.query(`insert into support_requests (user_id, category, subject, message) values ($1, 'question', 'Secret', 'private text')`, [alice.id]);
});
afterAll(() => db.end());

describe("tenant isolation", () => {
  it("has row-level security on every public table", async () => {
    const { rows } = await db.query(`select relname from pg_class c join pg_namespace n on n.oid = relnamespace where nspname = 'public' and relkind in ('r','p') and not relrowsecurity`);
    expect(rows).toEqual([]);
  });
  it.each(["profiles", "monitored_products", "monitored_listings", "monitoring_rules", "support_requests", "terms_acceptances", "notification_preferences", "subscriptions"])("hides another customer's %s", async (t) => {
    const key = t === "profiles" ? "id" : ["monitored_listings", "monitoring_rules"].includes(t) ? "monitored_product_id" : "user_id";
    const owner = key === "monitored_product_id" ? monitor : alice.id;
    expect((await alice.client.from(t).select("*").eq(key, owner)).data?.length).toBeGreaterThan(0);
    expect((await bob.client.from(t).select("*").eq(key, owner)).data ?? []).toEqual([]);
    expect((await anon().from(t).select("*")).data ?? []).toEqual([]);
  });
  it("never shows a customer who on our staff entered a price, or their notes", async () => {
    await db.query(`insert into price_observations (listing_id, retailer_id, status, amount_cents, currency, method, source_url, reviewed_by, channel, provenance) values ($1, $2, 'confirmed', 100, 'AUD', 'human', 'https://x.example/', $3, 'human', '{"note":"private"}')`, [listing.listingId, listing.retailerId, bob.id]);
    const read = (cols: string) => alice.client.from("price_observations").select(cols).eq("listing_id", listing.listingId);
    expect((await read("amount_cents,status,channel,observed_at")).data?.length).toBeGreaterThan(0);
    for (const c of ["*", "provenance", "reviewed_by", "provenance->note"]) { const r = await read(c); expect(r.error?.code, c).toBe("42501"); expect(r.data).toBeNull(); }
    expect((await alice.client.from("price_observations").select("id").not("reviewed_by", "is", null)).error?.code).toBe("42501");
  });
  it("says whether checks are running to customers only", async () => {
    await db.query(`delete from worker_heartbeats`); expect((await alice.client.rpc("checks_running")).data).toBe(false);
    await db.query(`insert into worker_heartbeats (worker_id, kind, started_at, last_seen_at) values ('t', 'tracker', now(), now())`); expect((await alice.client.rpc("checks_running")).data).toBe(true);
    await db.query(`update worker_heartbeats set last_seen_at = now() - interval '3 minutes'`); expect((await alice.client.rpc("checks_running")).data).toBe(false); await db.query(`delete from worker_heartbeats`);
    expect((await anon().rpc("checks_running")).error).toBeTruthy();
  });
  it("names a switched-off store at once, and ends a link that nobody opened for an hour", async () => {
    const check = async (u: string) => (await alice.client.rpc("store_check", { p_url: u })).data; await db.query(`delete from worker_heartbeats`);
    // A restricted store's link is taken, because the same model is looked for at other stores. Without that it is refused at once.
    const jb = "https://www.jbhifi.com.au/products/x", elsewhere = (on: boolean) => db.query(`update system_settings set value = to_jsonb($1::boolean) where key = 'elsewhere_enabled'`, [on]); expect(await check(jb)).toEqual({ open: true, store: "JB Hi-Fi" });
    await elsewhere(false); try { expect(await check(jb)).toEqual({ open: false, store: "JB Hi-Fi" }); } finally { await elsewhere(true); }
    expect(await check("https://www.thegoodguys.com.au/x")).toEqual({ open: true, store: "The Good Guys" }); expect(await check("https://shop.unknown-store.com.au/x")).toEqual({ open: true, store: null });
    const paste = async (u: U) => (await u.client.rpc("track_link", { p_url: "https://www.thegoodguys.com.au/waiting" })).data as string, state = async (id: string) => (await db.query(`select v.status, v.result ->> 'reason' as reason, j.status as job from url_previews v join monitoring_jobs j on j.preview_id = v.id where v.id = $1`, [id])).rows[0];
    const old = await paste(alice), fresh = await paste(alice), his = await paste(bob); await db.query(`update url_previews set created_at = now() - interval '61 minutes' where id = any ($1)`, [[old, his]]);
    await db.query(`insert into worker_heartbeats (worker_id, kind, started_at, last_seen_at) values ('t', 'tracker', now(), now())`); expect((await alice.client.rpc("close_waiting_links")).data).toBe(0); await db.query(`delete from worker_heartbeats`);
    expect((await alice.client.rpc("close_waiting_links")).data).toBe(1); expect(await state(old)).toEqual({ status: "failed", reason: "worker_unavailable", job: "cancelled" }); expect((await state(fresh)).status).toBe("pending"); expect((await state(his)).status).toBe("pending");
    expect((await bob.client.rpc("dismiss_link", { p_preview: fresh })).error?.message).toBe("not_found"); expect((await alice.client.rpc("dismiss_link", { p_preview: fresh })).error).toBeNull(); expect(await state(fresh)).toMatchObject({ status: "rejected", job: "cancelled" }); await bob.client.rpc("dismiss_link", { p_preview: his });
    for (const f of ["store_check", "close_waiting_links"]) expect((await anon().rpc(f, f === "store_check" ? { p_url: "https://x.com.au/" } : {})).error, f).toBeTruthy();
  });
  it("blocks changes to another customer's data", async () => {
    await bob.client.from("monitored_products").update({ name: "hacked" }).eq("id", monitor);
    await bob.client.from("monitored_products").delete().eq("id", monitor);
    expect((await db.query(`select name from monitored_products where id = $1`, [monitor])).rows[0].name).toBe("Mine");
    expect((await bob.client.from("monitoring_rules").insert({ monitored_product_id: monitor, type: "price_below", threshold_cents: 1 })).error).toBeTruthy();
  });
  it("does not let a customer insert a price", async () => {
    for (const t of ["price_observations", "product_listings", "products", "price_history_aggregates"]) expect((await alice.client.from(t).insert({})).error?.code, t).toBe("42501");
    expect((await alice.client.from("product_listings").update({ current_cents: 1 }).eq("id", listing.listingId)).error?.code).toBe("42501");
  });
  it("does not let a customer raise their own access", async () => {
    expect((await alice.client.from("user_roles").insert({ user_id: alice.id, role_code: "super_admin" })).error).toBeTruthy();
    expect((await alice.client.from("profiles").update({ status: "active" }).eq("id", alice.id)).error).toBeTruthy();
    expect((await bob.client.from("subscriptions").insert({ user_id: bob.id })).error).toBeTruthy();
    expect((await bob.client.from("trial_records").update({ ends_at: "2099-01-01" }).eq("user_id", bob.id)).error).toBeTruthy();
    expect((await alice.client.from("profiles").update({ phone_verified_at: new Date().toISOString() }).eq("id", alice.id)).error).toBeTruthy();
  });
  it("keeps operational tables and message contents closed", async () => {
    for (const t of ["system_settings", "administrator_audit_logs", "payment_events", "monitoring_jobs", "security_events", "worker_heartbeats", "retailer_access_policies"]) expect((await alice.client.from(t).select("*")).data ?? [], t).toEqual([]);
    expect((await alice.client.from("notification_deliveries").select("data")).error).toBeTruthy();
    expect((await alice.client.from("trial_records").select("email_hash")).error).toBeTruthy();
    expect((await alice.client.from("phone_verifications").select("*")).error).toBeTruthy();
  });
  it("exposes no internal function", async () => {
    const { rows } = await db.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = pronamespace where nspname in ('public','private') and prosecdef and has_function_privilege('anon', p.oid, 'execute')`);
    // check_request runs before every API call, so signed-out visitors need it. It returns nothing and its schema is not exposed.
    expect(rows.map((r) => r.proname).sort()).toEqual(["business_details", "check_request", "current_legal_versions", "service_status", "supplier_event", "supplier_products", "unsubscribe"]);
  });
});

describe("administrators", () => {
  it("need a second factor when the owner requires it", async () => {
    const op = await makeUser();
    await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [op.id]);
    const ask = async (aal: string, perm: string, must = true) => {
      const c = await db.connect();
      try { await c.query("begin"); await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: op.id, aal })]); await c.query(`update system_settings set value = $1 where key = 'admin_requires_mfa'`, [must]); return (await c.query(`select private.has_permission($1) as ok`, [perm])).rows[0].ok; }
      finally { await c.query("rollback"); c.release(); }
    };
    expect(await ask("aal1", "system.read")).toBe(false); expect(await ask("aal2", "system.read")).toBe(true); expect(await ask("aal1", "system.read", false)).toBe(true);
    await db.query(`update user_roles set role_code = 'support' where user_id = $1`, [op.id]);
    expect(await ask("aal2", "billing.write")).toBe(false);
  });
  it("cannot rewrite the audit log", async () => {
    await db.query(`insert into administrator_audit_logs (action, target_type) values ('test', 'test')`);
    await expect(db.query(`update administrator_audit_logs set action = 'x'`)).rejects.toThrow(/cannot be changed/);
    await expect(db.query(`delete from administrator_audit_logs`)).rejects.toThrow(/cannot be changed/);
    expect((await admin.from("administrator_audit_logs").delete().gt("id", 0)).error).toBeTruthy();
  });
});

describe("two-step sign-in", () => {
  it("is enforced by the API itself, not only by the website", async () => {
    const u = await makeUser({ trial: true }); expect((await u.client.from("profiles").select("id")).data).toHaveLength(1);
    const f = (await u.client.auth.mfa.enroll({ factorType: "totp" })).data!; expect((await u.client.from("profiles").select("id")).data).toHaveLength(1);
    const done = await u.client.auth.mfa.challengeAndVerify({ factorId: f.id, code: totp(f.totp!.secret) }); expect(done.error).toBeNull();
    expect((await u.client.from("profiles").select("id")).data).toHaveLength(1);
    const thief = anon(); await thief.auth.signInWithPassword({ email: u.email, password: "correct-horse-9" });
    expect((await thief.from("profiles").select("id")).error?.message).toBe("second_step_required"); expect((await thief.rpc("export_my_data")).error?.message).toBe("second_step_required"); expect((await thief.rpc("delete_my_account")).error?.message).toBe("second_step_required");
  });
});
