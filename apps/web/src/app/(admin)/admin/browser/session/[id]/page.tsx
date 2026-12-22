import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ButtonLink, PageHead } from "@/components/ui";
import { requireAdmin } from "../../../_lib/admin";
import type { SessionState } from "../../_parts/types";
import { Operator } from "./operator";
export const metadata: Metadata = { title: "Visible browser" };
export default async function Session({ params }: { params: Promise<{ id: string }> }) {
  const a = await requireAdmin("operations.write"); if (a.stop) return a.stop; const { id } = await params; if (!/^[0-9a-f-]{36}$/.test(id)) notFound(); const s = await a.load<SessionState | null>("admin_browser_session", { p_id: id }); if (!s) notFound();
  return <div className="space-y-6"><PageHead title="Visible browser" lead={`${s.title ?? s.retailer}. A separate browser on our server, with nothing saved in it. Every step is recorded.`}><ButtonLink kind="secondary" href={s.task_id ? `/admin/browser/reviews/${s.task_id}` : `/admin/browser/stores/${s.retailer_id}`}>{s.task_id ? "Back to the problem" : "Back to the store"}</ButtonLink></PageHead><Operator first={s} /></div>;
}
