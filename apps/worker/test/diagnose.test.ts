import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, emptyIdentity, emptyResult, totalsOf, type VisitReport } from "@ptp/engine";
import { db, makeAdmin } from "../../../tests/db/helpers";
import { runDiagnosis, type Diagnoser } from "../src/diagnose";
import { runJob, type Extractor, type Job } from "../src/jobs";
import type { Replayer } from "../src/intelligence";

let ops: Awaited<ReturnType<typeof makeAdmin>>, auditor: typeof ops, n = 0;
const online = async (features: string[]) => { await db.query(`insert into browser_workers (reader_id, started_at, stats) values ('diag', now(), $1) on conflict (reader_id) do update set last_seen_at = now(), stats = excluded.stats`, [JSON.stringify({ features })]); await db.query(`insert into worker_heartbeats (worker_id, kind, stats, started_at, last_seen_at) values ('diag', 'tracker', $1, now(), now()) on conflict (worker_id) do update set last_seen_at = now(), stats = excluded.stats`, [JSON.stringify({ features })]); };
beforeAll(async () => { ops = await makeAdmin("operations_admin"); auditor = await makeAdmin("auditor"); });
beforeEach(async () => { await db.query(`delete from monitoring_jobs`); await db.query(`delete from worker_heartbeats`); await db.query(`delete from browser_workers`); await online(["diagnose"]); });
afterAll(async () => { await db.query(`delete from worker_heartbeats where worker_id = 'diag'`); await db.query(`delete from browser_workers where reader_id = 'diag'`); await db.end(); });

const one = async (sql: string, ...v: unknown[]) => (await db.query(sql, v)).rows[0];
const rpc = async (fn: string, args: object, u = ops) => { const r = await u.client.rpc(fn, args); return r.error ? r.error.message : r.data; };
async function store() {
  const domain = `diag${Date.now()}x${n++}.example`, id = (await one(`insert into retailers (name, homepage) values ($1, $2) returning id`, domain, `https://${domain}`)).id as string;
  await db.query(`insert into retailer_domains values ($1, $2)`, [domain, id]); await db.query(`insert into retailer_access_policies (retailer_id, min_delay_seconds) values ($1, 1)`, [id]); await db.query(`insert into retailer_adapters (retailer_id) values ($1)`, [id]);
  return { id, domain, url: `https://www.${domain}/products/1` };
}
const start = (url: string, x: object = {}) => rpc("admin_start_diagnosis", { p_url: url, p_listing: null, p_visible: null, p_reason: "find out why", ...x });
const config = { ...DEFAULT_CONFIG, dataPaths: [{ kind: "current" as const, label: "/api/price", path: "items.*.price", unit: "cents" as const }] };
const report = (x: Partial<VisitReport> = {}): VisitReport => ({ outcome: "read", reason: null, httpStatus: 200, finalUrl: "https://x.example/", visible: false, ms: 900, readiness: null, consentWall: false, traits: null, timing: null, requests: [], totals: totalsOf([]), console: [], data: [], ...x });
const say = (x: Partial<Awaited<ReturnType<Diagnoser>>> = {}): Diagnoser => async (q) => ({ result: emptyResult(q.url, "confirmed", null, { amountCents: 24900, currency: "AUD", product: { ...emptyIdentity(), name: "Lamp" }, durationMs: 900 }), httpStatus: 200, retryAfterSeconds: null, insight: { structure: null, readiness: null, browserMs: 800, requests: 5, bytes: 1000, shot: { data: Buffer.from("ffd8ff00", "hex").toString("base64"), width: 1, height: 1 }, snapshot: null, proposal: null, test: null }, report: report(), rules: { config, basis: ["seen during a browser diagnosis"] }, ...x });
const never: Extractor = async () => { throw new Error("a diagnosis must not read a price the ordinary way"); };
const run = async (id: string, d?: Diagnoser) => { const j = (await db.query(`update monitoring_jobs set status = 'running', attempts = attempts + 1 where subject_id = $1 returning *`, [id])).rows[0] as Job; await runJob(db, j, never, undefined, undefined, undefined, d); return j; };
const read = async (id: string, u = ops) => (await rpc("admin_diagnoses", { p_id: id }, u)).rows[0];

describe("a browser diagnosis", () => {
  it("visits once, keeps the report and a picture, counts the visit, and records no price", async () => {
    const s = await store(), id = await start(s.url, { p_visible: true }); let asked: unknown; await run(id, async (q) => { asked = q; return say()(q); });
    expect(asked).toEqual({ url: s.url, variantKey: null, saved: null, visible: true }); expect(await read(id, auditor)).toMatchObject({ status: "done", outcome: "read", result: { cents: 24900, name: "Lamp" }, has_rules: true, has_shot: true, compared: false }); expect(Buffer.from(await rpc("admin_shot", { p_kind: "diagnosis", p_id: id }), "base64").toString("hex")).toBe("ffd8ff00");
    expect(await one(`select visits, runs, browser_visits as b from adapter_health_daily where retailer_id = $1`, s.id)).toEqual({ visits: 1, runs: 0, b: 1 }); expect((await one(`select count(*)::int as n from price_observations where retailer_id = $1`, s.id)).n).toBe(0);
    expect(await one(`select actor_id, reason from administrator_audit_logs where action = 'browser.diagnose' and target_id = $1`, id)).toEqual({ actor_id: ops.id, reason: "find out why" });
  });
  it("treats a refusal like any other: the store waits, and no second look is possible", async () => {
    const s = await store(), id = await start(s.url); await run(id, say({ result: emptyResult(s.url, "blocked", "challenge"), report: report({ outcome: "refused", reason: "challenge" }), rules: null, insight: undefined }));
    expect((await one(`select blocked_until > now() + interval '23 hours' as waits from retailer_access_policies where retailer_id = $1`, s.id)).waits).toBe(true); expect(await start(s.url)).toBe("store_closed"); expect((await one(`select kind from review_tasks where retailer_id = $1`, s.id)).kind).toBe("restricted_access");
  });
  it("does not open a store that closed while it waited", async () => { const s = await store(), id = await start(s.url); await db.query(`update retailer_access_policies set access = 'restricted' where retailer_id = $1`, [s.id]); await run(id, async () => { throw new Error("visited"); }); expect(await read(id)).toMatchObject({ status: "failed", error: "store_closed" }); });
  it("starts only when it can finish", async () => {
    const s = await store(); expect(await start("https://nobody-knows.example/a")).toBe("unknown_store"); expect(await start(`http://${s.domain}/a`)).toBe("unknown_store"); expect(await start(s.url, { p_reason: "" })).toBe("reason_required");
    await online([]); expect(await start(s.url)).toBe("checker_old"); await db.query(`delete from browser_workers`); expect(await start(s.url)).toBe("reader_offline"); await online(["diagnose"]);
    const id = await start(s.url); expect(id).toMatch(/^[0-9a-f-]{36}$/); expect(await start(s.url)).toBe("check_running"); await run(id); expect(await read(id)).toMatchObject({ status: "failed", error: "reader_unavailable" });
    await db.query(`insert into browser_diagnoses (retailer_id, url, status, requested_by) select $1, 'https://x.example', 'done', $2 from generate_series(1, 11)`, [s.id, ops.id]); expect(await start(s.url)).toBe("diagnosis_limit");
  });
  it("turns a finding into a proposed version that nobody uses before it is tested and approved", async () => {
    const s = await store(), id = await start(s.url); await run(id, say()); const v = await rpc("admin_diagnosis_rules", { p_id: id, p_reason: "price in page data" }); expect(await one(`select status, origin, config -> 'dataPaths' as p from retailer_adapter_versions where id = $1`, v)).toEqual({ status: "proposed", origin: "operator", p: config.dataPaths });
    expect((await one(`select active_version_id from retailer_adapters where retailer_id = $1`, s.id)).active_version_id).toBeNull(); expect(await read(id)).toMatchObject({ version_status: "proposed", revision: 1 }); expect(await rpc("admin_adapter_version", { p_id: v, p_action: "activate", p_urls: null, p_reason: "now" })).toBe("not_tested");
    const t = await store(), bad = await start(t.url); await run(bad, say({ rules: { config: { cookies: "a=b" }, basis: ["x"] } })); expect(await read(bad)).toMatchObject({ has_rules: false }); expect(await rpc("admin_diagnosis_rules", { p_id: bad, p_reason: "try it" })).toBe("no_change");
  });
  it("keeps a person's own visit beside it, only from the same store, and removes it on request", async () => {
    const s = await store(), id = await start(s.url); await run(id, say()); const visit = { host: `www.${s.domain}`, app: "Firefox", traits: null, requests: [], timing: null }, attach = (v: object | null) => rpc("admin_attach_visit", { p_id: id, p_visit: v });
    expect(await attach({ ...visit, host: "www.other.example" })).toBe("other_store_file"); expect(await attach({ ...visit, cookies: "a=b" })).toBe("bad_input"); expect(await attach({ ...visit, requests: Array.from({ length: 4000 }, () => ({ path: Math.random().toString(36).repeat(10) })) })).toBe("bad_input");
    expect(await attach(visit)).toBeNull(); expect(await read(id)).toMatchObject({ compared: true, own_visit: visit }); expect(await attach(null)).toBeNull(); expect((await read(id)).compared).toBe(false); expect((await one(`select may_visit from (select private.may_visit($1) as may_visit) x`, s.id)).may_visit).toBe(true);
  });
  it("runs a job that was delivered twice only once", async () => { const s = await store(), id = await start(s.url), j = await run(id, say()); let visits = 0; await runDiagnosis(db, { ...j }, async (q) => { visits++; return say()(q); }); expect(visits).toBe(0); });
});

describe("upkeep", () => {
  const upkeep = async (v: string) => (await one(`select private.diagnosis_upkeep($1) as n`, v)).n as number;
  it("ends what can't finish and deletes what is old", async () => {
    const s = await store(), id = await start(s.url); await db.query(`update browser_diagnoses set created_at = now() - interval '2 minutes' where id = $1`, [id]); await upkeep("a"); expect((await read(id)).status).toBe("queued"); await db.query(`delete from monitoring_jobs`); await upkeep("a"); expect(await read(id)).toMatchObject({ status: "failed", error: "reader_unavailable" });
    await db.query(`update browser_diagnoses set created_at = now() - interval '31 days' where id = $1`, [id]); await upkeep("a"); expect(await read(id)).toBeUndefined();
  });
  it("replays saved pages against the rules in use after the reader changed, without visiting, and tells a person when one breaks", async () => {
    const s = await store(), v = (await one(`insert into retailer_adapter_versions (retailer_id, revision, status, origin, config, approved_by, approved_at) values ($1, 1, 'active', 'operator', $2, $3, now()) returning id`, s.id, JSON.stringify(config), ops.id)).id; await db.query(`update retailer_adapters set active_version_id = $2 where retailer_id = $1`, [s.id, v]);
    await db.query(`insert into adapter_test_pages (retailer_id, url, expected_cents, snapshot, confirmed_by) values ($1, $2, 24900, '\\x00', $3)`, [s.id, s.url, ops.id]); await db.query(`update retailer_adapters set rules_checked_with = 'v1', rules_checked_at = now() where retailer_id <> $1`, [s.id]);
    expect(await upkeep("v1")).toBe(1); expect(await upkeep("v1")).toBe(0);
    const replay = (passed: boolean): Replayer => async (q) => ({ result: emptyResult(s.url, "confirmed", null, { amountCents: passed ? 24900 : 9900 }), test: { passed, reason: passed ? "matches" : "read a different price", cents: passed ? 24900 : 9900, expected: q.knownCents ?? null }, proposal: null });
    const drain = async (r: Replayer) => { const j = (await db.query(`update monitoring_jobs set status = 'running' where kind = 'adapter_test' returning *`)).rows[0] as Job; await runJob(db, j, never, undefined, r); await db.query(`delete from monitoring_jobs`); };
    await drain(replay(true)); expect((await db.query(`select 1 from review_tasks where retailer_id = $1`, [s.id])).rowCount).toBe(0);
    await db.query(`update retailer_adapters set rules_checked_with = 'v2' where retailer_id <> $1`, [s.id]); expect(await upkeep("v2")).toBe(1); await drain(replay(false)); expect(await one(`select kind, reason, detail ->> 'cents' as cents from review_tasks where retailer_id = $1`, s.id)).toEqual({ kind: "adapter_update", reason: "regression", cents: "9900" });
    expect((await one(`select status from retailer_adapter_versions where id = $1`, v)).status).toBe("active");
    await db.query(`update retailer_adapters set rules_checked_with = 'v3' where retailer_id <> $1`, [s.id]); expect(await upkeep("v3")).toBe(1); await drain(replay(true)); expect((await one(`select status from review_tasks where retailer_id = $1`, s.id)).status).toBe("resolved");
  });
});
