import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import pg from "pg";
import { emptyResult, RULES_VERSION } from "@ptp/engine";
import { runJob, type Extraction, type Extractor, type Job } from "./jobs";
import type { Downloader } from "./sources";
import type { Diagnoser } from "./diagnose";
import type { Replayer } from "./intelligence";
import { relayOperator, type OperatorBrowser } from "./operator";
import { dispatch, providersFromEnv } from "./notify";
import { runAnalyst, type AnalystOptions } from "./analyst";
import { databaseSsl } from "./ssl";
import { Turn } from "./turn";

/** A secret can also be given as a file, so that Docker never shows it: DATABASE_URL_FILE names the file with DATABASE_URL. */
const need = (k: string) => { const f = process.env[`${k}_FILE`], v = process.env[k] || (f && readFileSync(f, "utf8").trim()); if (!v) throw new Error(`${k} is required`); return v; };
const version = (process.env.APP_VERSION ?? process.env.RENDER_GIT_COMMIT)?.slice(0, 40) || null;
/** Warnings and errors also go to the admin area's log. A failure to save one stays in the console only. */
const log = (level: "info" | "warn" | "error", msg: string, extra: object = {}) => {
  console.log(JSON.stringify({ level, msg, at: new Date().toISOString(), ...extra }));
  if (level !== "info") db.query(`insert into app_logs (source, level, message, version, detail) values ('tracker', $1, $2, $3, $4)`, [level, msg, version, JSON.stringify(extra)]).catch(() => {});
};
const db = new pg.Pool({ connectionString: need("DATABASE_URL"), max: Number(process.env.DB_POOL ?? 8), ssl: databaseSsl(need("DATABASE_URL"), process.env) });
db.on("error", (e) => log("error", "database connection lost", { error: e.message }));
const extractorUrl = need("EXTRACTOR_URL"), token = need("EXTRACTOR_TOKEN"), appUrl = need("APP_URL").replace(/\/$/, "");
/** Where the reader takes signed tasks. It answers on its own port, with a secret of its own. */
const taskSecret = process.env.EXTRACTOR_TASK_SECRET || (process.env.EXTRACTOR_TASK_SECRET_FILE ? readFileSync(process.env.EXTRACTOR_TASK_SECRET_FILE, "utf8").trim() : "");
const taskUrl = process.env.EXTRACTOR_TASK_URL || (() => { try { const u = new URL(extractorUrl); return `${u.protocol}//${u.hostname}:${process.env.TASK_PORT ?? 8082}`; } catch { return ""; } })();
const slots = Number(process.env.WORKER_SLOTS ?? 4), id = `${process.env.HOSTNAME ?? "worker"}-${randomUUID().slice(0, 8)}`, turn = new Turn(db, id);
const providers = providersFromEnv(process.env);
let stopping = false, waiting: boolean | null = null, running = 0, done = 0, lastOk = Date.now();

/** Asks the price reader. An expected refusal arrives as a short code, such as session_over. */
async function reader<T>(path: string, body: object | null, timeout = 110_000): Promise<T> {
  const r = await fetch(`${extractorUrl}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(r.status === 409 ? ((await r.json()) as { error: string }).error : `extractor HTTP ${r.status}`);
  return (await r.json()) as T;
}
const replay: Replayer = (q) => reader("/v1/replay", q), diagnose: Diagnoser = (q) => reader("/v1/diagnose", q);
/** Only settings whose names start with SOURCE_ can be used, so a data source can never be pointed at another secret. */
const download: Downloader = async ({ secret, ...q }) => { const value = secret ? process.env[`SOURCE_${secret}`] : null; if (secret && !value) throw new Error(`the setting SOURCE_${secret} is missing on the tracker`); return reader("/v1/download", { ...q, secret: value }, 120_000); };
const operator: OperatorBrowser = { open: (q) => reader("/v1/session/open", q, 75_000), act: (q) => reader("/v1/session/act", q, 60_000), close: async (id) => { await reader("/v1/session/close", { id }, 15_000); } };
const extract: Extractor = async (req) => {
  try { return await reader<Extraction>("/v1/extract", req); } catch (e) { log("warn", "extractor unavailable", { error: (e as Error).message }); return { result: emptyResult(req.url, "extraction_failed", "server_error", { notes: ["extraction service unavailable"] }), httpStatus: null, retryAfterSeconds: null }; }
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function slot() {
  while (!stopping) {
    if (!turn.mine) { await pause(1000); continue; }
    let job: Job | undefined;
    try { job = (await db.query(`select * from private.claim_job($1, 180)`, [id])).rows[0]; lastOk = Date.now(); } catch (e) { log("error", "claim failed", { error: (e as Error).message }); await pause(5000); }
    if (!job) { await pause(1000 + Math.random() * 500); continue; }
    running++;
    const t = Date.now();
    try { await runJob(db, job, extract, undefined, replay, download, diagnose); log("info", "job finished", { job: job.id, kind: job.kind, ms: Date.now() - t }); } catch (e) { log("error", "job failed", { job: job.id, error: (e as Error).message }); } finally { running--; done++; }
  }
}
/** Repeats a task without overlapping itself. One worker at a time holds the named lock. */
async function every(ms: number, name: string, fn: (c: pg.PoolClient) => Promise<unknown>, exclusive = true) {
  while (!stopping) {
    if (!turn.mine) { await pause(1000); continue; }
    try {
      const c = await db.connect();
      try {
        const ok = !exclusive || (await c.query(`select pg_try_advisory_lock(hashtext($1)) as ok`, [`task:${name}`])).rows[0].ok;
        if (ok) try { await fn(c); } finally { if (exclusive) await c.query(`select pg_advisory_unlock(hashtext($1))`, [`task:${name}`]); }
      } finally { c.release(); }
    } catch (e) { log("error", `${name} failed`, { error: (e as Error).message }); }
    await pause(ms);
  }
}
const beat = async () => {
  if (version) await db.query(`insert into app_releases (source, version) values ('tracker', $1) on conflict (source, version) do update set last_seen_at = now()`, [version]).catch(() => {});
  const was = waiting, ok = await turn.renew(version, { features: ["diagnose"], slots, running, done, email: providers.email?.name ?? null, sms: providers.sms?.name ?? null, rss_mb: Math.round(process.memoryUsage().rss / 1e6) });
  lastOk = Date.now(); waiting = !ok;
  if (waiting !== was) log("info", waiting ? "another tracker is running, waiting" : "working", { id });
};

const health = http.createServer((_, res) => { const ok = Date.now() - lastOk < 60_000; res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }); res.end(JSON.stringify({ ok, waiting, running, done })); }).listen(Number(process.env.PORT ?? 8081));
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, async () => { if (stopping) return; stopping = true; log("info", "stopping"); for (let i = 0; i < 120 && running; i++) await pause(1000); await turn.release().catch(() => {}); health.close(); await db.end(); process.exit(0); });

log("info", "tracker ready", { id, slots, email: providers.email?.name ?? "off", sms: providers.sms?.name ?? "off" });
if (!providers.email) log("warn", "email is off: set EMAIL_FROM with RESEND_API_KEY or SMTP_URL");
if (!providers.sms) log("warn", "SMS is off: set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_SENDER");
for (let i = 0; i < slots; i++) void slot();
void (async () => { while (!stopping) { await beat().catch((e: Error) => log("error", "heartbeat failed", { error: e.message })); await pause(15_000); } })();
void every(30_000, "schedule", async (c) => { await c.query(`select private.recover_jobs()`); await c.query(`select private.recover_browser()`); const n = (await c.query(`select private.enqueue_due_checks(500) as n`)).rows[0].n; if (n) log("info", "checks queued", { n }); });
/** The analyst: queue the pages customers follow, send each one signed task to the reader, deliver what it reads. */
const analystSetup = (): AnalystOptions | null => taskSecret && taskUrl
  ? { id, taskUrl, secret: taskSecret, appUrl, log, leaseSeconds: Number(process.env.ANALYST_LEASE_SECONDS ?? 180), limit: Number(process.env.ANALYST_BATCH ?? 4), timeoutMs: Number(process.env.ANALYST_TIMEOUT_MS ?? 120_000) } : null;
void every(5_000, "analyst", async (c) => {
  // Present once its migration is installed. A new release of this program may arrive first.
  if (!(await c.query(`select to_regprocedure('private.queue_price_requests(integer)') is not null as ok`)).rows[0].ok) return;
  const o = analystSetup(); if (!o) return;
  await c.query(`select private.recover_price_requests()`);
  const queued = (await c.query(`select private.queue_price_requests(200) as n`)).rows[0].n as number;
  const round = await runAnalyst(db, o);
  if (queued || round.claimed) log("info", "analyst round", { queued, ...round });
});
void every(800, "operator", async (c) => { if (!(await relayOperator(c, operator))) await pause(1200); });
void every(30_000, "reader", async (c) => { const { startedAt, ...stats } = await reader<{ startedAt: string }>("/v1/stats", null, 10_000);
  await c.query(`insert into browser_workers (reader_id, started_at, stats) values ($1, $2, $3) on conflict (reader_id) do update set last_seen_at = now(), stats = excluded.stats`, [startedAt, startedAt, JSON.stringify(stats)]); });
void every(60_000, "diagnoses", async (c) => {
  // Present once its migration is installed. A new release of this program may arrive first.
  if ((await c.query(`select to_regprocedure('private.diagnosis_upkeep(text)') is not null as ok`)).rows[0].ok) { const n = (await c.query(`select private.diagnosis_upkeep($1) as n`, [`${version ?? "local"} ${RULES_VERSION}`])).rows[0].n; if (n) log("info", "saved pages queued for a replay", { n }); }
});
void every(3_000, "notify", () => dispatch(db, { ...providers, appUrl }), false);
void every(3_600_000, "maintenance", async (c) => { await c.query(`select private.daily_maintenance()`); await c.query(`select private.apply_retention()`);
  // Present once the billing migration is installed.
  if ((await c.query(`select to_regprocedure('private.billing_maintenance()') is not null as ok`)).rows[0].ok) await c.query(`select private.billing_maintenance()`);
  await c.query(`select private.browser_maintenance()`);
  await c.query(`delete from worker_heartbeats where last_seen_at < now() - interval '7 days'`); });
