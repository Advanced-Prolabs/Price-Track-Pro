import type { Metadata } from "next";
import { Badge, PageHead } from "@/components/ui";
import { ago, dateTime } from "@/lib/format";
import { LogTabs } from "../../_components/nav";
import { Table } from "../../_components/parts";
import { requireAdmin, rows } from "../../_lib/admin";
import { words } from "../../_lib/text";
export const metadata: Metadata = { title: "Releases" };
export default async function Releases() {
  const a = await requireAdmin("system.read"); if (a.stop) return a.stop;
  const { data } = await rows<{ source: string; version: string; first_seen_at: string; last_seen_at: string }>(a.db.from("app_releases").select("*").order("first_seen_at", { ascending: false }).limit(100)), newest = new Set(["website", "tracker"].map((s) => data.find((r) => r.source === s)));
  return <><PageHead title="Logs and history" lead="Each version of the website and the trackers that has run, and when it started. Compare a start time with when errors began." /><LogTabs system security={a.can("security.read")} />
    <Table label="Releases" head={["Part", "Version", "First ran", "Last seen"]} empty="No releases recorded. The website records them on Vercel once SUPABASE_SECRET_KEY is set, and a tracker records its own on Render." min={520}>{data.map((r) => <tr key={r.source + r.version}><td>{words(r.source)}</td><td><code>{r.version.slice(0, 12)}</code> {newest.has(r) && <Badge tone="ok">Newest</Badge>}</td><td>{dateTime(r.first_seen_at)}</td><td>{ago(r.last_seen_at)}</td></tr>)}</Table></>;
}
