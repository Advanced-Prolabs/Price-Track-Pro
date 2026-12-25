// Builds the folder for a Windows computer with Docker Desktop: node docker/build.mjs <output folder>
// It holds the parts of this repository that the two images are built from, taken from the last commit, and no secrets.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), ".."); if (!process.argv[2]) throw new Error("Say where to put the folder.");
const out = resolve(process.argv[2]), app = join(out, "app");
rmSync(out, { recursive: true, force: true }); mkdirSync(app, { recursive: true });
const PARTS = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ".dockerignore", "patches", "packages", "apps/worker/package.json", "apps/worker/Dockerfile", "apps/worker/src", "apps/extractor/package.json", "apps/extractor/Dockerfile", "apps/extractor/src", "apps/web/package.json", "docker/compose.yaml", "docker/seccomp.json", "docker/GUIDE.md", "docker/start.sh", "docker/stop.sh"];
// autocrlf would turn the files into Windows ones, which the Linux containers can't all read.
const tar = execFileSync("git", ["-c", "core.autocrlf=false", "archive", "HEAD", ...PARTS], { cwd: root, maxBuffer: 1e8 });
execFileSync("tar", ["-xf", "-", "-C", app], { input: tar });

const cmd = (name, lines) => writeFileSync(join(out, name), ["@echo off", "title Price Track Pro price checker", `cd /d "%~dp0"`,
  // Opened from inside the zip file, Windows unpacks this one file and nothing else.
  `if not exist "app\\docker\\compose.yaml" (`, "  echo The zip file hasn't been extracted yet, so nothing was started.", "  echo Close this window, right-click the zip file, choose Extract All, and open this file in the new folder.", `  if not defined PTP_NO_PAUSE pause`, "  exit /b 1", ")", ...lines, ""].join("\r\n"));
const compose = `call docker compose -f "app\\docker\\compose.yaml"`, wait = "if not defined PTP_NO_PAUSE pause";
const ready = [
  "where docker >nul 2>nul", "if errorlevel 1 (", "  echo Docker Desktop isn't installed on this computer yet.", "  echo Install it from https://docs.docker.com/desktop/setup/install/windows-install/ and start this again.", "  goto failed", ")",
  "call docker version >nul 2>nul", "if not errorlevel 1 goto ready", "echo Starting Docker Desktop. This can take a few minutes.",
  // Older versions don't have this command, so the program itself is the second way.
  "call docker desktop start >nul 2>nul", `if errorlevel 1 if exist "%ProgramFiles%\\Docker\\Docker\\Docker Desktop.exe" start "" "%ProgramFiles%\\Docker\\Docker\\Docker Desktop.exe"`,
  "set TRIES=0", ":waiting", "ping -n 6 127.0.0.1 >nul", "call docker version >nul 2>nul", "if not errorlevel 1 goto ready", "set /a TRIES+=1", "if %TRIES% lss 48 goto waiting",
  "echo Docker Desktop didn't start. Open it from the Start menu, accept its terms if it asks, wait until it says it is running, and start this again.", "goto failed", ":ready",
];
const failed = [":failed", "echo.", "echo It didn't work. Send a picture of this window, but not your password.", wait, "exit /b 1"];
cmd("Start price checker.cmd", ["echo Price Track Pro price checker", "echo.", `set "ALERTS_FILE=%~dp0alerts.env"`, ...ready,
  "echo Preparing. The first time downloads about 1 GB and can take 10 minutes or more.", `${compose} --profile setup build --quiet`, "if errorlevel 1 goto failed",
  `${compose} run --rm setup`, "if errorlevel 1 goto failed", `${compose} up -d --wait`, "if errorlevel 1 goto failed", "ping -n 4 127.0.0.1 >nul", "echo.",
  `${compose} run --rm setup node dist/setup.js --status`, "if errorlevel 1 goto failed",
  "echo.", "echo You can close this window. It keeps running while this computer is on, awake and running Docker Desktop.", wait, "exit /b 0", ...failed]);
cmd("Stop price checker.cmd", [`${compose} down`, "if errorlevel 1 goto failed", "echo Stopped. No prices are checked until you start it again.", wait, "exit /b 0", ...failed]);
cmd("Show activity.cmd", ["echo Close this window to stop looking. The price checker keeps running.", "echo.", `${compose} logs --follow --tail 50`]);
writeFileSync(join(out, "Read me.txt"), ["Price Track Pro price checker for Docker Desktop", "",
  "1. Install Docker Desktop: https://docs.docker.com/desktop/setup/install/windows-install/", "2. In its Settings, under General, turn on \"Start Docker Desktop when you sign in to your computer\".",
  "3. Right-click the zip file and choose Extract All. In the new folder, double-click \"Start price checker\". It asks for the database address and password once.", "",
  "Prices are checked while the computer is on, awake, signed in and running Docker Desktop. After a restart it carries on by itself.", "Run one price checker: this one, the one from the other zip file, or Render. A second one waits.", "",
  "It visits stores from your internet connection, says that it is Price Track Pro, and stops at a store that refuses.", "The price reader can't reach your home network and never receives the database password.", "The password is kept inside Docker on this computer. To remove it: docker volume rm ptp-checker_database", "",
  "Email and text alerts: put a file named alerts.env in this folder with the same settings Render would have, one NAME=value per line, then start it again.", ""].join("\r\n"));
// The step-by-step guide and the macOS/Linux start files go next to the Windows ones.
for (const f of ["GUIDE.md", "start.sh", "stop.sh"]) { copyFileSync(join(app, "docker", f), join(out, f === "GUIDE.md" ? "Step by step.md" : f)); if (f.endsWith(".sh")) chmodSync(join(out, f), 0o755); }
console.log(`Built ${out}`);
