import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";

/**
 * A database for the analyst tests that needs no Docker and no Supabase.
 *
 *  - ANALYST_ADMIN_DATABASE_URL set: connects there (any PostgreSQL 15+ you may create databases in) and makes a fresh database.
 *  - Otherwise: finds PostgreSQL's programs (PG_BIN, or /usr/lib/postgresql/*), starts a private server in a temporary folder and removes it afterwards.
 *
 * Then installs tests/analyst/shim.sql (what Supabase provides) and every file in supabase/migrations, in order, the way the real database gets them.
 */
declare module "vitest" { export interface ProvidedContext { analystDatabase: string } }
const root = path.resolve(import.meta.dirname, "../..");

function programs(): string {
  const dirs = [process.env.PG_BIN, ...(existsSync("/usr/lib/postgresql") ? readdirSync("/usr/lib/postgresql").sort().reverse().map((v) => `/usr/lib/postgresql/${v}/bin`) : [])];
  const found = dirs.find((d) => d && existsSync(path.join(d, "initdb")));
  if (!found) throw new Error("No PostgreSQL found. Install it (apt-get install postgresql), set PG_BIN to the folder with initdb, or set ANALYST_ADMIN_DATABASE_URL.");
  return found;
}
const freePort = () => new Promise<number>((ok, no) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => ok(p)); }); s.on("error", no); });

async function install(url: string) {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  try {
    await c.query(readFileSync(path.join(import.meta.dirname, "shim.sql"), "utf8"));
    for (const f of readdirSync(path.join(root, "supabase/migrations")).filter((n) => n.endsWith(".sql")).sort()) {
      try { await c.query(readFileSync(path.join(root, "supabase/migrations", f), "utf8")); } catch (e) { throw new Error(`${f}: ${(e as Error).message}`, { cause: e }); }
    }
  } finally { await c.end(); }
}

export default async function setup(project: TestProject) {
  let stop = async () => {};
  let admin = process.env.ANALYST_ADMIN_DATABASE_URL;
  if (!admin) {
    const bin = programs(), dir = mkdtempSync(path.join(os.tmpdir(), "ptp-analyst-pg-")), port = await freePort();
    execFileSync(path.join(bin, "initdb"), ["-D", dir, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { stdio: "ignore" });
    const r = spawnSync(path.join(bin, "pg_ctl"), ["-D", dir, "-w", "-l", path.join(dir, "log.txt"), "-o", `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c max_connections=60`, "start"], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`PostgreSQL did not start: ${r.stdout}${r.stderr}`);
    stop = async () => { spawnSync(path.join(bin, "pg_ctl"), ["-D", dir, "-m", "immediate", "stop"], { stdio: "ignore" }); rmSync(dir, { recursive: true, force: true }); };
    admin = `postgres://postgres@127.0.0.1:${port}/postgres`;
  }
  const base = new URL(admin);
  const name = `analyst_${process.pid}_${Date.now()}`, c = new pg.Client({ connectionString: admin }); await c.connect(); await c.query(`create database ${name}`); await c.end();
  base.pathname = `/${name}`;
  try { await install(base.toString()); } catch (e) { await stop(); throw e; }
  project.provide("analystDatabase", base.toString());
  return async () => {
    if (process.env.ANALYST_ADMIN_DATABASE_URL) { const d = new pg.Client({ connectionString: admin }); await d.connect(); await d.query(`drop database if exists ${name} with (force)`).catch(() => {}); await d.end(); }
    await stop();
  };
}
