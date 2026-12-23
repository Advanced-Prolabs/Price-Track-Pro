// Price Track Pro's price checker, for a person's own Windows computer. It starts the same reader and tracker that a
// server would run, using Microsoft Edge. The reader opens store pages, so it never receives the database password.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), SITE = "https://price-track-pro-web.vercel.app";
const folder = join(process.env.LOCALAPPDATA ?? join(homedir(), ".config"), "PriceTrackPro"), file = join(folder, "settings.json");
const say = (s) => console.log(`${new Date().toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit" })}  ${s}`);

async function settings() {
  const { databaseUrl } = await import(new URL("./tracker/check.mjs", import.meta.url)); let saved = null;
  if (process.argv.includes("--forget")) rmSync(file, { force: true });
  if (existsSync(file)) try { saved = JSON.parse(readFileSync(file, "utf8")).database; } catch { /* asked again */ }
  return databaseUrl(saved, (database) => { mkdirSync(folder, { recursive: true }); writeFileSync(file, JSON.stringify({ database }), { mode: 0o600 }); say(`Connected. Saved on this computer only, in ${file}`); });
}

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
// Only what a program needs to run on Windows. Nothing else of the person's is passed on.
const KEEP = ["SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP", "PATH", "Path", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "PROGRAMFILES", "ProgramFiles(x86)", "PROGRAMFILES(X86)", "ProgramData", "HOMEDRIVE", "HOMEPATH", "HOME", "PLAYWRIGHT_BROWSERS_PATH", "EGRESS_UPSTREAM_PROXY", "CHROMIUM_SANDBOX"];
const base = Object.fromEntries(KEEP.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
let closing = false; const running = new Set();
/** Starts one part, turns its log into plain lines, and starts it again if it stops. */
function part(script, env, onLine) {
  const began = Date.now(), p = spawn(process.execPath, [join(here, script)], { env: { ...base, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }); running.add(p);
  for (const s of [p.stdout, p.stderr]) createInterface({ input: s }).on("line", (l) => { let o; try { o = JSON.parse(l); } catch { return; } onLine(o); });
  p.on("exit", () => { running.delete(p); if (closing) return; if (Date.now() - began < 5000 && ++quick > 4) { say("The checker keeps stopping. Close this window, and send a picture of it if it happens again."); return stop(1); } setTimeout(() => part(script, env, onLine), 2000); });
}
let quick = 0;
const stop = (code = 0) => { closing = true; for (const p of running) p.kill(); process.exitCode = code; setTimeout(() => process.exit(code), 500); };
process.on("SIGINT", () => stop());

const KIND = { preview: "Read a pasted link", monitor: "Checked a tracked price", recheck: "Checked a price again", discover: "Studied a store", human: "Saved a price a person entered", adapter_test: "Tested reading rules", feed: "Loaded a feed" };
async function main() {
  const channel = process.env.BROWSER_CHANNEL ?? (process.platform === "win32" ? "msedge" : ""), port = await freePort(), token = randomBytes(24).toString("hex"), url = `http://127.0.0.1:${port}`;
  console.log("Price Track Pro price checker\n");
  const test = process.argv.find((a) => a.startsWith("--self-test")), database = test ? null : await settings(); if (!test && !database) return;
  const ready = new Promise((ok) => part("reader/main.mjs", { PORT: String(port), HOST: "127.0.0.1", EXTRACTOR_TOKEN: token, BROWSER_CHANNEL: channel, BOT_INFO_URL: `${SITE}/bot` }, (o) => { if (o.msg === "extractor ready") ok(true); else if (o.level === "error") say(o.msg === "the browser cannot start" ? `Microsoft Edge didn't start. ${o.error ?? ""}` : o.msg); }));
  await ready; say("Browser ready.");
  if (test) {
    const r = await fetch(`${url}/v1/extract`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ url: test.split("=")[1] ?? "https://example.com/", order: ["browser"] }) }).then((x) => x.json()), a = r.insight?.attempts?.[0];
    const ok = r.httpStatus === 200 && a?.method === "browser"; say(ok ? "Self-test passed: the browser opened a page." : `Self-test failed: ${JSON.stringify(r).slice(0, 600)}`); return stop(ok ? 0 : 1);
  }
  part("tracker/main.mjs", { DATABASE_URL: database, EXTRACTOR_URL: url, EXTRACTOR_TOKEN: token, APP_URL: SITE, APP_VERSION: "own-computer", WORKER_SLOTS: "2", DB_POOL: "6", PORT: String(await freePort()) }, (o) => {
    if (o.msg === "another tracker is running, waiting") say("Another price checker is already running, for example in Docker. This one waits, and takes over if that one stops.");
    else if (o.msg === "working") say(`Running. Paste a product link at ${SITE}\n       Keep this window open. Closing it stops the checks.\n`);
    else if (o.msg === "job finished") say(`${KIND[o.kind] ?? "Finished a check"} (${Math.max(1, Math.round(o.ms / 1000))} s)`);
    else if (o.level === "error") say(`Problem: ${o.msg}. ${o.error ?? ""}`);
  });
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
