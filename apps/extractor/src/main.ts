import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { createServer } from "./server";
import { ExtractionService } from "./service";
import { createTaskServer } from "./tasks";

for (const k of ["DATABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY", "STRIPE_SECRET_KEY"]) if (process.env[k]) throw new Error(`${k} must not be set on the extractor: it opens untrusted pages.`);
const sandbox = process.env.CHROMIUM_SANDBOX !== "false", channel = process.env.BROWSER_CHANNEL || undefined;
try { await (await chromium.launch({ chromiumSandbox: sandbox, channel })).close(); } catch (e) {
  console.error(JSON.stringify({ level: "error", msg: "the browser cannot start", sandbox, hint: "If the sandbox is refused, this host blocks user namespaces. Use a host that allows them. See docs/runbooks/deployment.md", error: (e as Error).message.slice(0, 300) }));
  process.exit(1);
}
const token = process.env.EXTRACTOR_TOKEN || (process.env.EXTRACTOR_TOKEN_FILE ? readFileSync(process.env.EXTRACTOR_TOKEN_FILE, "utf8").trim() : "");
const taskSecret = process.env.EXTRACTOR_TASK_SECRET || (process.env.EXTRACTOR_TASK_SECRET_FILE ? readFileSync(process.env.EXTRACTOR_TASK_SECRET_FILE, "utf8").trim() : "");
const service = new ExtractionService({
  contactUrl: process.env.BOT_INFO_URL ?? "https://example.com/bot", browserSlots: Number(process.env.BROWSER_SLOTS ?? 2),
  browser: { channel, maxMb: Number(process.env.BROWSER_MAX_MB ?? 1400) },
  sandbox, upstream: process.env.EGRESS_UPSTREAM_PROXY ? new URL(process.env.EGRESS_UPSTREAM_PROXY) : null,
});
await service.start();
const server = createServer(service, token);
const port = Number(process.env.PORT ?? 8080);
// On a person's own computer HOST is 127.0.0.1, so nobody else on their network can reach it.
server.listen(port, process.env.HOST, () => console.log(JSON.stringify({ level: "info", msg: "extractor ready", port })));
// The tracker's price requests come in on their own port and are signed with a second secret. Only numbers, addresses
// and store knowledge travel in a task; no address inside it is ever called back.
const tasks = taskSecret ? createTaskServer(service, { secret: taskSecret, maxActive: Number(process.env.TASK_SLOTS ?? 4), timeoutMs: Number(process.env.TASK_TIMEOUT_MS ?? 90_000) }) : null;
const taskPort = Number(process.env.TASK_PORT ?? 8082);
tasks?.listen(taskPort, process.env.HOST, () => console.log(JSON.stringify({ level: "info", msg: "task endpoint ready", port: taskPort })));
// The host starts a fresh copy when this one can no longer start browsers.
setInterval(() => { if (service.healthy) return; console.error(JSON.stringify({ level: "error", msg: "browsers keep failing to start, restarting" })); process.exit(1); }, 15_000).unref();
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { server.close(); tasks?.close(); void service.stop().then(() => process.exit(0)); });
