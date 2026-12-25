import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "../../apps/extractor/src/server";
import { ExtractionService } from "../../apps/extractor/src/service";
import { env } from "../db/helpers";
import { startShops } from "./shops";

// The real extractor and the real tracker, with made-up shops in place of the internet.
const token = "end-to-end-test-token-only", dir = process.env.E2E_CERTS!;
const upstream = await startShops({ key: readFileSync(`${dir}/shop.key`), cert: readFileSync(`${dir}/shop.crt`) }, 8099);
// The browser trusts this one throwaway key and no other.
const spki = createHash("sha256").update(new X509Certificate(readFileSync(`${dir}/shop.crt`)).publicKey.export({ type: "spki", format: "der" })).digest("base64");
const service = new ExtractionService({ contactUrl: "http://127.0.0.1:3000/bot", sandbox: false, upstream, resolve: async () => ["203.0.114.10"], browser: { extraArgs: [`--ignore-certificate-errors-spki-list=${spki}`] } });
await service.start();
createServer(service, token).listen(8090, "127.0.0.1");
const worker = spawn("npx", ["tsx", "--import", "./tests/e2e/search.ts", "apps/worker/src/main.ts"], { stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: "8091", DATABASE_URL: env.DB_URL, EXTRACTOR_URL: "http://127.0.0.1:8090", EXTRACTOR_TOKEN: token, APP_URL: "http://127.0.0.1:3000", EMAIL_FROM: "Price Track Pro <alerts@example.test>", SEARCH_GOOGLE_APP: "projects/test/locations/global/collections/default_collection/engines/test", SEARCH_GOOGLE_KEY: "test-only", SMTP_URL: "smtp://127.0.0.1:54325" } });
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { worker.kill("SIGTERM"); void service.stop().then(() => process.exit(0)); });
