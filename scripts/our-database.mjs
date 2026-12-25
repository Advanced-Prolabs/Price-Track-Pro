// Starts or resets the local test database with the files named in supabase/our-migrations.txt and no others.
//   node scripts/our-database.mjs start | reset
// The repository also holds database files for the analyst's app, which has its own database. They are not opened here, only named.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const run = { start: ["start", "-x", "studio,imgproxy,edge-runtime,logflare,vector,realtime,storage-api,postgres-meta,supavisor"], reset: ["db", "reset"] }[process.argv[2]];
if (!run) { console.error("Use: node scripts/our-database.mjs start | reset"); process.exit(1); }
const from = resolve(import.meta.dirname, "../supabase"), there = readdirSync(join(from, "migrations")).filter((f) => f.endsWith(".sql"));
const ours = readFileSync(join(from, "our-migrations.txt"), "utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const missing = ours.filter((f) => !there.includes(f)); if (missing.length) { console.error(`Listed in our-migrations.txt, but not in supabase/migrations: ${missing.join(", ")}`); process.exit(1); }
const left = there.filter((f) => !ours.includes(f)); console.log(`${ours.length} database files loaded. ${left.length ? `Left out, because our-migrations.txt doesn't name them: ${left.join(", ")}` : "None left out."}`);

const dir = mkdtempSync(join(tmpdir(), "our-database-")), to = join(dir, "supabase"); let code;
try {
  mkdirSync(join(to, "migrations"), { recursive: true }); copyFileSync(join(from, "config.jsonc"), join(to, "config.jsonc")); cpSync(join(from, "templates"), join(to, "templates"), { recursive: true });
  for (const f of ours) copyFileSync(join(from, "migrations", f), join(to, "migrations", f));
  code = spawnSync("pnpm", ["exec", "supabase", ...run, "--workdir", dir], { stdio: "inherit", cwd: resolve(from, "..") }).status ?? 1;
} finally { rmSync(dir, { recursive: true, force: true }); }
process.exit(code);
