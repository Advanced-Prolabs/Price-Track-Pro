import { exportCsv } from "../../_lib/export";
export const GET = (r: Request) => exportCsv(r, "admin_export_audit", "audit-log", ["id", "created_at", "actor_id", "action", "target_type", "target_id", "reason", "before", "after"], (x) => x);
