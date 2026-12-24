import type pg from "pg";
import type { Queryable } from "../pool.js";

export interface AuditEntry {
  actor: string;
  action: string;
  method?: string | null;
  path?: string | null;
  statusCode?: number | null;
  requestId?: string | null;
  remoteIp?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Audit trail. Written for every state-changing API call. Failures here are
 * logged but never break the request they describe.
 */
export class AuditRepository {
  constructor(private readonly db: Queryable) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.db.query(
      `insert into service_audit_logs
         (actor, action, method, path, status_code, request_id, remote_ip, entity_type, entity_id, metadata)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        entry.actor,
        entry.action,
        entry.method ?? null,
        entry.path ?? null,
        entry.statusCode ?? null,
        entry.requestId ?? null,
        entry.remoteIp ?? null,
        entry.entityType ?? null,
        entry.entityId ?? null,
        JSON.stringify(entry.metadata ?? {}),
      ],
    );
  }

  async list(options: { limit?: number; entityType?: string; entityId?: string } = {}): Promise<AuditEntry[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (options.entityType) {
      params.push(options.entityType);
      clauses.push(`entity_type = $${params.length}`);
    }
    if (options.entityId) {
      params.push(options.entityId);
      clauses.push(`entity_id = $${params.length}`);
    }
    params.push(options.limit ?? 100);
    const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
    const result = await this.db.query<{ actor: string; action: string; method: string | null; path: string | null; status_code: number | null }>(
      `select actor, action, method, path, status_code from service_audit_logs ${where}
       order by occurred_at desc limit $${params.length}`,
      params,
    );
    return result.rows.map((row) => ({
      actor: row.actor,
      action: row.action,
      method: row.method,
      path: row.path,
      statusCode: row.status_code,
    }));
  }
}
