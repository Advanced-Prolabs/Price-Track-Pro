// Builds the Chrome extension: node build.mjs [folder] [zip]. It talks to one address only, the website it is built for.
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url)), out = resolve(process.argv[2] ?? join(here, "dist")), env = process.env;
const app = (env.NEXT_PUBLIC_APP_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : "https://price-track-pro-web.vercel.app")).replace(/\/$/, "");
if (new URL(app).origin !== app || !/^(https:|http:\/\/(127\.0\.0\.1|localhost)(:|$))/.test(app)) throw new Error(`Not an address this extension may use: ${app}`);
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true }); cpSync(join(here, "static"), out, { recursive: true });
// A match pattern has no port.
const manifest = readFileSync(join(here, "static/manifest.json"), "utf8").replace("__APP__/*", `${new URL(app).protocol}//${new URL(app).hostname}/*`).replaceAll("__APP__", app);
writeFileSync(join(out, "manifest.json"), manifest);
await build({ entryPoints: ["background", "popup"].map((n) => join(here, `src/${n}.ts`)), bundle: true, format: "esm", target: "chrome120", minify: true, legalComments: "none", define: { __APP__: JSON.stringify(app) }, alias: { "@ptp/engine": join(here, "../../packages/engine/src/index.ts") }, outdir: out });

if (process.argv[3]) {
  const parts = [], list = []; let at = 0;
  for (const f of readdirSync(out).sort()) {
    const raw = readFileSync(join(out, f)), data = deflateRawSync(raw), name = Buffer.from(`price-track-pro-extension/${f}`), h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(8, 4); h.writeUInt16LE(33, 8); h.writeUInt32LE(crc32(raw), 10); h.writeUInt32LE(data.length, 14); h.writeUInt32LE(raw.length, 18); h.writeUInt16LE(name.length, 22);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 0, 24); c.writeUInt32LE(at, 42);
    parts.push(Buffer.from("PK\x03\x04", "latin1"), h, name, data); list.push(c, name); at += 30 + name.length + data.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(list.length / 2, 8); end.writeUInt16LE(list.length / 2, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  mkdirSync(dirname(resolve(process.argv[3])), { recursive: true }); writeFileSync(process.argv[3], Buffer.concat([...parts, dir, end]));
}
console.log(`Built the extension for ${app} in ${out}`);
