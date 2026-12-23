import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../../tests/db/helpers";
import { LEASE, Turn } from "../src/turn";

const names = async () => (await db.query(`select worker_id from worker_heartbeats order by 1`)).rows.map((r) => r.worker_id);
const silent = (id: string, seconds = LEASE + 1) => db.query(`update worker_heartbeats set last_seen_at = clock_timestamp() - make_interval(secs => $2) where worker_id = $1`, [id, seconds]);

describe("one tracker at a time", () => {
  beforeEach(async () => { await db.query(`delete from worker_heartbeats`); });

  it("lets the second one wait without showing it as running, and take over when the first stops", async () => {
    const a = new Turn(db, "a"), b = new Turn(db, "b");
    expect(a.mine).toBe(false); expect(await a.renew("docker", {})).toBe(true); expect(a.mine).toBe(true);
    expect(await b.renew(null, {})).toBe(false); expect(b.mine).toBe(false); expect(await names()).toEqual(["a"]);
    expect(await a.renew("docker", {})).toBe(true); await a.release(); expect(a.mine).toBe(false); expect(await b.renew(null, {})).toBe(true);
  });

  it("waits for an older tracker that knows nothing about taking turns", async () => {
    await db.query(`insert into worker_heartbeats values ('zip', 'tracker', 'own-computer', now(), now())`);
    const b = new Turn(db, "b"); expect(await b.renew(null, {})).toBe(false); await silent("zip"); expect(await b.renew(null, {})).toBe(true);
  });

  it("stops one that slept at once, before it asks the database, and doesn't let it push out the new one", async () => {
    let now = 1_000_000; const a = new Turn(db, "a", () => now), b = new Turn(db, "b"); await a.renew(null, {}); await silent("a");
    expect(await b.renew(null, {})).toBe(true); now += LEASE * 1000; expect(a.mine).toBe(false);
    expect(await a.renew(null, {})).toBe(false); expect(await b.renew(null, {})).toBe(true); expect(await names()).toEqual(["b"]);
  });

  it("stops working when the database can't be reached", async () => {
    let now = 1_000_000, down = false; const a = new Turn({ query: ((q: string, v: unknown[]) => down ? Promise.reject(new Error("offline")) : db.query(q, v)) as typeof db.query }, "a", () => now); await a.renew(null, {});
    down = true; now += 15_000; await expect(a.renew(null, {})).rejects.toThrow("offline"); expect(a.mine).toBe(true); now += LEASE * 1000; expect(a.mine).toBe(false);
  });

  it("leaves one working when several start in the same moment", async () => {
    for (let round = 0; round < 10; round++) {
      await db.query(`delete from worker_heartbeats`); const all = ["a", "b", "c"].map((n) => new Turn(db, n));
      await Promise.all(all.map((t) => t.renew(null, {}))); await Promise.all(all.map((t) => t.renew(null, {}))); await Promise.all(all.map((t) => t.renew(null, {})));
      expect(all.filter((t) => t.mine)).toHaveLength(1); expect(await names()).toHaveLength(1);
    }
  });
});
