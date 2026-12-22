export const dynamic = "force-dynamic";
export const GET = () => Response.json({ ok: true, version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "local" });
