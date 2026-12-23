// On Windows: node docker/check-start-file.mjs <built folder> [start file of the zip version]. Runs the start file with a stand-in for docker that writes down each call.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = process.argv[2], system = `${process.env.SystemRoot}\\System32`; let bad = 0;
const expect = (what, ok, got) => { console.log(`${ok ? "ok" : "FAILED"}  ${what}`); if (!ok) { bad++; console.log(got); } };
function run(file, stub, from = folder) {
  const dir = mkdtempSync(join(tmpdir(), "docker stub ")), log = join(dir, "calls.txt");
  // This machine keeps its own docker.exe in System32, so the PATH holds only the two Windows programs that the file uses.
  for (const f of ["where.exe", "ping.exe"]) copyFileSync(join(system, f), join(dir, f));
  if (stub) writeFileSync(join(dir, "docker.cmd"), ["@echo off", `>>"${log}" echo %*`, ...stub.map((l) => l.replaceAll("{dir}", dir)), "exit /b 0", ""].join("\r\n"));
  const r = spawnSync(`"${join(from, file)}"`, { shell: true, encoding: "utf8", timeout: 90_000, env: { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT, TEMP: tmpdir(), PATH: dir, PTP_NO_PAUSE: "1" } });
  return { code: r.status, out: r.stdout + r.stderr, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split(/\r?\n/).map((l) => l.replace(/compose -f "app\\docker\\compose\.yaml" /, "").trim()) : [] };
}
const START = "Start price checker.cmd", all = ["version", "--profile setup build --quiet", "run --rm setup", "up -d --wait", "run --rm setup node dist/setup.js --status"];
let r = run(START, []); expect("does every step in order", r.code === 0 && r.calls.join("|") === all.join("|"), r);
// Docker answers only from the second time it is asked.
r = run(START, [`if "%1"=="version" if not exist "{dir}\\asked" (echo x>"{dir}\\asked" & exit /b 1)`]); expect("starts Docker Desktop and waits for it", r.code === 0 && r.calls.join("|") === ["version", "desktop start", ...all].join("|"), r);
r = run(START, null); expect("says where to get Docker Desktop", r.code === 1 && r.out.includes("docs.docker.com"), r);
r = run(START, [`if "%4"=="run" exit /b 1`]); expect("stops when the setup doesn't finish", r.code === 1 && !r.calls.includes("up -d --wait") && r.out.includes("not your password"), r);
// As Windows does when the file is opened inside the zip: this one file, alone in a temporary folder.
for (const [name, path] of [["Docker", join(folder, START)], ["zip", process.argv[3]]]) if (path) { const alone = mkdtempSync(join(tmpdir(), "from zip ")); copyFileSync(path, join(alone, START)); r = run(START, [], alone); expect(`says to extract the ${name} version first`, r.code === 1 && !r.calls.length && r.out.includes("Extract All"), r); }
r = run("Stop price checker.cmd", []); expect("stops it", r.code === 0 && r.calls.join() === "down", r);
process.exitCode = bad ? 1 : 0;
