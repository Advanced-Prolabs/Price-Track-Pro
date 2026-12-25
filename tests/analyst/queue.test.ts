import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { claim, db, one, request, row, store } from "./harness";

afterAll(() => db.end());
beforeEach(async () => { await db.query(`delete from price_requests`); await db.query(`update system_settings set value = 'false' where key = 'analyst_enabled'`); });

describe("the price request queue", () => {
  it("1. asks for one look at a page, and a second ask is answered with the one already waiting", async () => {
    const s = await store(), a = await request(s.listing), b = await request(s.listing);
    expect(a.status).toBe("pending"); expect(b.id).toBe(a.id);
    expect(a.supplier_id).toBe(s.supplier!.id);
    expect((await one(`select count(*)::int as n from price_requests where listing_id = $1`, s.listing)).n).toBe(1);
    // A different reason is a different request.
    expect((await request(s.listing, "manual")).id).not.toBe(a.id);
  });

  it("2. refuses bad input and a page nobody follows when a customer asks", async () => {
    const s = await store();
    await expect(db.query(`select public.request_price($1, '   ')`, [s.listing])).rejects.toThrow(/bad_input/);
    await expect(db.query(`select public.request_price($1, 'x', interval '1 minute')`, [s.listing])).rejects.toThrow(/bad_input/);
    await expect(db.query(`select public.request_price($1, 'x', interval '30 days')`, [s.listing])).rejects.toThrow(/bad_input/);
    await expect(db.query(`select public.request_price(gen_random_uuid(), 'x')`)).rejects.toThrow(/not_found/);
    // As a customer who follows nothing: the page is not found, not "forbidden", so its existence isn't shown.
    const stranger = (await one(`insert into auth.users (email) values ('stranger@example.test') returning id`)).id;
    const c = await db.connect();
    try {
      await c.query("begin");
      await c.query(`select set_config('request.jwt.claim.sub', $1, true)`, [stranger]);   // for this transaction only
      await expect(c.query(`select public.request_price($1, 'x')`, [s.listing])).rejects.toThrow(/not_found/);
    } finally { await c.query("rollback").catch(() => {}); c.release(); }
  });

  it("3. claims atomically: two workers at once never take the same request", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await request((await store()).listing)).id);
    const rounds = await Promise.all(Array.from({ length: 6 }, (_, i) => claim(`worker-${i}`, 120, 4)));
    const taken = rounds.flat().map((r) => r.id);
    expect(new Set(taken).size).toBe(taken.length);          // nobody twice
    expect(taken.length).toBe(12);                           // nothing left behind
    for (const r of rounds.flat()) expect(r).toMatchObject({ status: "processing", attempts: 1 });
    expect((await claim("late-worker")).length).toBe(0);     // and a held request is skipped
    expect(ids.length).toBe(12);
  });

  it("4. gives a request its own look id, and keeps it with the worker that holds it", async () => {
    const s = await store(), r = await request(s.listing), [c] = await claim("w1", 90);
    expect(c!.id).toBe(r.id); expect(c!.execution_id).toMatch(/^[0-9a-f-]{36}$/);
    const held = await row(r.id); expect(held.lease_owner).toBe("w1"); expect(held.event_id).toBe(`analyst_${r.id}`);
    expect(new Date(held.lease_expires_at).getTime() - Date.now()).toBeGreaterThan(60_000);
  });

  it("5. takes back a request whose worker stopped, and another worker carries on", async () => {
    const s = await store(), r = await request(s.listing); await claim("dead-worker", 60);
    expect((await one(`select private.recover_price_requests() as n`)).n).toBe(0);      // lease still running: left alone
    await db.query(`update price_requests set lease_expires_at = now() - interval '1 second' where id = $1`, [r.id]);
    expect((await one(`select private.recover_price_requests() as n`)).n).toBe(1);
    expect(await row(r.id)).toMatchObject({ status: "retry_scheduled", lease_owner: null, error_code: "lease_expired", attempts: 1 });
    const [again] = await claim("live-worker"); expect(again).toMatchObject({ id: r.id, lease_owner: "live-worker", attempts: 2 });
  });

  it("6. ends a request that has been tried often enough, instead of trying for ever", async () => {
    const s = await store(), r = await request(s.listing);
    await db.query(`update price_requests set max_attempts = 2 where id = $1`, [r.id]);
    for (let i = 0; i < 2; i++) { await claim(`w${i}`); await db.query(`update price_requests set lease_expires_at = now() - interval '1 second' where id = $1`, [r.id]); await db.query(`select private.recover_price_requests()`); }
    expect(await row(r.id)).toMatchObject({ status: "failed", attempts: 2 }); expect((await row(r.id)).completed_at).not.toBeNull();
    expect((await claim("w9")).length).toBe(0);
  });

  it("7. lets a request run out of time, but never drops a message that was already read", async () => {
    const a = await request((await store()).listing, "a"), b = await request((await store()).listing, "b");
    await db.query(`update price_requests set expires_at = now() - interval '1 minute' where id in ($1, $2)`, [a.id, b.id]);
    await db.query(`update price_requests set delivery = '{"eventId":"analyst_x"}', outcome = 'confirmed' where id = $1`, [b.id]);
    await db.query(`select private.recover_price_requests()`);
    expect((await row(a.id)).status).toBe("expired");
    const taken = await claim("w1"); expect(taken.map((t) => t.id)).toEqual([b.id]);
    expect(taken[0]!.attempts).toBe(0);                      // delivering is not another look at the page
  });

  it("8. never looks at a store that says no, and leaves its requests alone", async () => {
    const s = await store({ access: "allowed" }), r = await request(s.listing);
    await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.retailer]);
    expect(await claim("w1")).toEqual([]);
    await db.query(`select private.recover_price_requests()`);
    expect(await row(r.id)).toMatchObject({ status: "unsupported", error_code: "store_not_available" });
    const blocked = await store(); await request(blocked.listing);
    await db.query(`update retailer_access_policies set blocked_until = now() + interval '1 hour' where retailer_id = $1`, [blocked.retailer]);
    expect(await claim("w1")).toEqual([]);
  });

  it("9. queues the pages that are due only when an administrator has switched it on, and only once each", async () => {
    const s = await store();
    expect((await one(`select private.queue_price_requests(50) as n`)).n).toBe(0);      // off by default
    await db.query(`update system_settings set value = 'true' where key = 'analyst_enabled'`);
    expect((await one(`select private.queue_price_requests(50) as n`)).n).toBeGreaterThanOrEqual(1);
    expect((await one(`select private.queue_price_requests(50) as n`)).n).toBe(0);      // already waiting
    expect((await one(`select count(*)::int as n from price_requests where listing_id = $1`, s.listing)).n).toBe(1);
    // A page with no supplier connection is not queued: there would be nowhere to send the answer.
    await db.query(`delete from price_requests`);
    const bare = await store({ connect: false });
    await db.query(`select private.queue_price_requests(50)`);
    expect((await one(`select count(*)::int as n from price_requests where listing_id = $1`, bare.listing)).n).toBe(0);
  });

  it("10. keeps the queue away from browsers and customers", async () => {
    for (const fn of ["private.claim_price_requests(text,int,int)", "private.recover_price_requests()", "private.queue_price_requests(int)", "private.supplier_key(uuid)"]) {
      expect((await one(`select has_function_privilege('anon', $1, 'execute') or has_function_privilege('authenticated', $1, 'execute') as bad`, fn)).bad, fn).toBe(false);
      expect((await one(`select has_function_privilege('service_role', $1, 'execute') as ok`, fn)).ok, fn).toBe(true);
    }
    expect((await one(`select has_table_privilege('authenticated', 'public.price_requests', 'select') or has_table_privilege('anon', 'public.price_requests', 'select') as bad`)).bad).toBe(false);
    expect((await one(`select relrowsecurity as on from pg_class where oid = 'public.price_requests'::regclass`)).on).toBe(true);
  });
});
