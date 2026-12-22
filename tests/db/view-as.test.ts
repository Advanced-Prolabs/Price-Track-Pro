import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { anon, db, env, makeAdmin, makeListing, makeUser, watch } from "./helpers";

type U = Awaited<ReturnType<typeof makeUser>>;
let owner: U, c: U, other: U, mine: string;
const as = async (who: U, target: string) => createClient(env.API_URL, env.PUBLISHABLE_KEY, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${(await who.client.auth.getSession()).data.session!.access_token}`, "x-view-as": target } } });
const start = (who: U, p_user: string) => who.client.rpc("admin_view_as", { p_user, p_reason: "Checking a report" });
beforeAll(async () => { [owner, c, other] = await Promise.all([makeAdmin("super_admin"), makeUser({ plan: "pro" }), makeUser({ plan: "pro" })]) as [U, U, U]; mine = await watch(c.id, [(await makeListing()).listingId]); await watch(other.id, [(await makeListing()).listingId]); });
afterAll(() => db.end());

describe("viewing as a customer", () => {
  it("needs a recorded start, and then shows exactly what the customer sees", async () => {
    const v = await as(owner, c.id); expect((await v.from("profiles").select("id")).error?.message).toBe("view_ended");
    expect((await start(owner, c.id)).error).toBeNull();
    expect((await v.rpc("viewing")).data).toMatchObject({ id: c.id, email: c.email }); expect((await v.from("profiles").select("id")).data).toEqual([{ id: c.id }]); expect((await v.from("monitored_products").select("id")).data).toEqual([{ id: mine }]);
    expect((await v.rpc("my_entitlement")).data).toMatchObject({ source: "subscription", plan: { code: "pro" } }); expect((await v.rpc("admin_me")).data).toBeNull(); expect((await v.rpc("admin_customers")).error?.message).toBe("forbidden");
    // The owner's own requests are not affected.
    expect((await owner.client.rpc("admin_me")).data.roles).toEqual(["Super Administrator"]); expect((await owner.client.rpc("viewing")).data).toBeNull();
    expect((await db.query(`select reason from administrator_audit_logs where action = 'customer.view_as' and target_id = $1 and actor_id = $2`, [c.id, owner.id])).rows).toEqual([{ reason: "Checking a report" }]);
  });
  it("refuses every kind of change", async () => {
    await start(owner, c.id); const v = await as(owner, c.id), codes = [
      (await v.from("profiles").update({ display_name: "x" }).eq("id", c.id)).error?.code, (await v.from("monitored_products").delete().eq("id", mine)).error?.code, (await v.from("support_requests").insert({ user_id: c.id, category: "other", subject: "abc", message: "abcdefghijk" })).error?.code,
      (await v.rpc("accept_legal")).error?.code, (await v.rpc("delete_my_account")).error?.code, (await v.rpc("request_preview", { p_url: "https://www.thegoodguys.com.au/x", p_variant: null })).error?.code,
    ];
    expect(codes).toEqual(Array(6).fill("25006")); expect((await db.query(`select 1 from auth.users where id = $1`, [c.id])).rowCount).toBe(1);
  });
  it("covers only the chosen customer, for an hour", async () => {
    await start(owner, c.id); expect((await (await as(owner, other.id)).from("profiles").select("id")).error?.message).toBe("view_ended");
    await db.query(`update private.view_sessions set expires_at = now() where admin_id = $1`, [owner.id]); expect((await (await as(owner, c.id)).from("profiles").select("id")).error?.message).toBe("view_ended");
    await start(owner, c.id); await owner.client.rpc("admin_stop_viewing"); expect((await (await as(owner, c.id)).from("profiles").select("id")).error?.message).toBe("view_ended");
  });
  it("is no use to anyone else", async () => {
    const support = await makeAdmin("support") as U; expect((await start(support, c.id)).error?.message).toBe("forbidden"); expect((await start(other, c.id)).error?.message).toBe("forbidden"); await start(owner, c.id);
    for (const who of [support, other]) expect((await (await as(who, c.id)).from("profiles").select("id")).error?.message).toBe("view_ended");
    expect((await start(owner, support.id)).error?.message).toBe("administrator_account"); expect((await start(owner, owner.id)).error?.message).toBe("own_account");
    // Losing the role ends it at once, and so does the customer becoming an administrator.
    const second = await makeAdmin("super_admin") as U; await start(second, c.id); const v = await as(second, c.id); expect((await v.from("profiles").select("id")).data).toHaveLength(1); await db.query(`delete from user_roles where user_id = $1`, [second.id]); expect((await v.from("profiles").select("id")).error?.message).toBe("view_ended");
    await start(owner, other.id); await db.query(`insert into user_roles (user_id, role_code) values ($1, 'support')`, [other.id]); expect((await (await as(owner, other.id)).from("profiles").select("id")).error?.message).toBe("view_ended");
  });
  it("still needs the owner's second step", async () => {
    await start(owner, c.id); const thief = anon(); await thief.auth.signInWithPassword({ email: owner.email, password: "correct-horse-9" }); expect((await (await as({ ...owner, client: thief }, c.id)).from("profiles").select("id")).error?.message).toBe("second_step_required");
  });
});
