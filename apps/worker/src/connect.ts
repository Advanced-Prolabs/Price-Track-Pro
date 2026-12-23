import { createInterface } from "node:readline";
import pg from "pg";
import { databaseSsl } from "./ssl";

export const PROJECT = "xufmvbwxnzjqgwgolufk", SITE = "https://price-track-pro-web.vercel.app";

/** Puts the password into the address that Supabase shows, and says in plain words what is wrong with it. */
export function databaseAddress(raw: string, password: string): { url: string; problem?: undefined } | { url?: undefined; problem: string } {
  const m = /^postgres(?:ql)?:\/\/([^:@/]+)(?::(.*))?@([^@/:]+):(\d+)\/(\w+)/.exec(raw.trim().replace(/^["']|["']$/g, ""));
  if (!m) return { problem: "That isn't a database address. It starts with postgresql://" };
  const [, user, , host, port, name] = m as unknown as string[];
  if (!user!.includes(PROJECT) && !host!.includes(PROJECT)) return { problem: "That address belongs to another Supabase project. Use the project price-track-pro." };
  if (!/\.pooler\.supabase\.com$/.test(host!) || port !== "5432") return { problem: "Use the address under Session pooler. It contains pooler.supabase.com:5432" };
  return { url: `postgresql://${user}:${encodeURIComponent(password)}@${host}:${port}/${name}` };
}

async function query<T>(url: string, sql: string): Promise<T> {
  const c = new pg.Client({ connectionString: url, ssl: databaseSsl(url, process.env), connectionTimeoutMillis: 15_000 });
  try { await c.connect(); return (await c.query(sql)).rows[0] as T; } finally { await c.end().catch(() => {}); }
}

/** Null when the tracker can work with this database, otherwise what to tell the person. Never contains the address. */
export async function check(url: string): Promise<{ problem: string; retry: boolean } | null> {
  try {
    const { ok } = await query<{ ok: boolean }>(url, `select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'price_observations' and column_name = 'price_type') as ok`);
    return ok ? null : { retry: true, problem: "Connected, but the ninth database file hasn't been run yet. Run it in the Supabase SQL Editor, then start this again." };
  } catch (e) {
    const { code, message } = e as { code?: string; message: string };
    if (code === "28P01" || /password authentication/i.test(message)) return { retry: false, problem: "Supabase didn't accept that password. A new password can take a minute to start working." };
    if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|timeout/i.test(`${code} ${message}`)) return { retry: true, problem: "Couldn't reach the database. Check the internet connection and try again." };
    return { retry: false, problem: `The database didn't accept the connection: ${message.slice(0, 160)}` };
  }
}

/** Which kinds of tracker have shown a sign of life just now, by the name each one reports. */
export const running = async (url: string) => (await query<{ names: string[] }>(url, `select coalesce(array_agg(distinct coalesce(version, 'server')), '{}') as names from worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '45 seconds'`)).names;

async function ask(question: string, hidden = false) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true }) as ReturnType<typeof createInterface> & { _writeToOutput(s: string): void }, write = rl._writeToOutput.bind(rl); let typed = false;
  if (hidden) rl._writeToOutput = (s) => { if (!typed) write(s); };
  const answer = await new Promise<string | null>((r) => { rl.on("close", () => r(null)); rl.question(question, r); typed = true; }); rl.close(); if (hidden) console.log();
  if (answer === null) process.exit(1);
  return answer.trim();
}

/** The address saved earlier if it still works, otherwise asks for it. Null when trying again later is the only thing that helps. */
export async function databaseUrl(saved: string | null, save: (url: string) => void): Promise<string | null> {
  if (saved) { const bad = await check(saved); if (!bad) return saved; console.log(`\n${bad.problem}\n`); if (bad.retry) return null; }
  console.log(`\nThis is needed once.\n\n1. Open https://supabase.com/dashboard/project/${PROJECT}?showConnect=true and copy the address under "Session pooler".\n2. Have the database password ready. If you don't know it, choose a new one at\n   https://supabase.com/dashboard/project/${PROJECT}/database/settings\n`);
  for (;;) {
    const raw = await ask("Paste the Session pooler address, then press Enter: "), password = await ask("Type or paste the database password (it stays hidden), then press Enter: ", true), a = databaseAddress(raw, password);
    const bad = a.problem === undefined ? await check(a.url) : { problem: a.problem };
    if (!bad) { save(a.url!); return a.url!; }
    console.log(`\n${bad.problem}\n`);
  }
}
