import { createServer } from "./server";
import { ExtractionService } from "./service";

for (const k of ["DATABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEY", "STRIPE_SECRET_KEY"]) if (process.env[k]) throw new Error(`${k} must not be set on the extractor: it opens untrusted pages.`);
const token = process.env.EXTRACTOR_TOKEN ?? "";
const service = new ExtractionService({
  contactUrl: process.env.BOT_INFO_URL ?? "https://example.com/bot", browserSlots: Number(process.env.BROWSER_SLOTS ?? 2),
  sandbox: process.env.CHROMIUM_SANDBOX !== "false", upstream: process.env.EGRESS_UPSTREAM_PROXY ? new URL(process.env.EGRESS_UPSTREAM_PROXY) : null,
});
await service.start();
const server = createServer(service, token);
const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(JSON.stringify({ level: "info", msg: "extractor ready", port })));
for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { server.close(); void service.stop().then(() => process.exit(0)); });
