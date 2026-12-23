// Builds the folder that runs the price checker on a person's own Windows computer:
//   node scripts/checker/build.mjs <output folder> [path to a Windows node.exe]
import { cpSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "../.."), out = process.argv[2], exe = process.argv[3]; if (!out) throw new Error("Say where to put the folder.");
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const engine = join(root, "packages/engine/src/index.ts"), common = { bundle: true, platform: "node", format: "esm", target: "node22", outExtension: { ".js": ".mjs" }, logLevel: "warning",
  // Some libraries inside still load Node's own modules the older way.
  banner: { js: `import { createRequire as __r } from "node:module"; const require = __r(import.meta.url);` } };
await build({ ...common, entryPoints: { "reader/main": join(root, "apps/extractor/src/main.ts") }, outdir: out, alias: { "@ptp/engine": engine, playwright: "playwright-core" }, external: ["playwright-core"] });
await build({ ...common, entryPoints: { "tracker/main": join(root, "apps/worker/src/main.ts"), "tracker/check": join(root, "scripts/checker/check.ts") }, outdir: out, alias: { "@ptp/engine": engine }, external: ["pg-native"], nodePaths: [join(root, "apps/worker/node_modules")] });
const playwright = realpathSync(dirname(createRequire(join(root, "apps/extractor/package.json")).resolve("playwright/package.json")));
cpSync(realpathSync(join(playwright, "../playwright-core")), join(out, "node_modules/playwright-core"), { recursive: true, dereference: true });
cpSync(join(root, "scripts/checker/checker.mjs"), join(out, "checker.mjs"));
if (exe) cpSync(exe, join(out, "node.exe"));
writeFileSync(join(out, "Start price checker.cmd"), ["@echo off", "title Price Track Pro price checker", `cd /d "%~dp0"`,
  // Opened from inside the zip file, Windows unpacks this one file and nothing else.
  "if not exist checker.mjs (", "  echo The zip file hasn't been extracted yet, so nothing was started.", "  echo Close this window, right-click the zip file, choose Extract All, and open this file in the new folder.", `  if "%~1"=="" pause`, "  exit /b 1", ")",
  `if exist node.exe (set "NODE=node.exe") else (set "NODE=node")`, `"%NODE%" checker.mjs %*`, "set CODE=%ERRORLEVEL%", `if "%~1"=="" pause`, "exit /b %CODE%", ""].join("\r\n"));
writeFileSync(join(out, "Read me.txt"), ["Price Track Pro price checker", "", "1. Unzip the whole folder first. It doesn't work from inside the zip file.", "2. Double-click \"Start price checker\". It asks for the database address and password once.", "3. Keep its window open, and paste a product link on the website.", "", "It opens store pages with Microsoft Edge in the background, says that it is Price Track Pro, and stops at a store that refuses.", "It doesn't use your own Edge profile, cookies or sign-ins.", "The database password is saved in your Windows user folder: AppData\\Local\\PriceTrackPro\\settings.json. Delete that file to remove it.", ""].join("\r\n"));
console.log(`Built ${out}`);
