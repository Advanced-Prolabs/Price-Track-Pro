import type { Queryable } from "../pool.js";

/**
 * Service instance registry.
 *
 * Every process records a heartbeat so operators can see which workers are
 * alive. It is also how a restarted container proves it came back: the same
 * instance id updates its row instead of creating a new one.
 */

export interface ServiceInstance {
  instanceId: string;
  role: string;
  startedAt: Date;
  lastHeartbeatAt: Date;
  metadata: Record<string, unknown>;
}

export class InstanceRepository {
  constructor(private readonly db: Queryable) {}

  /** Creates or refreshes this instance's row. */
  async heartbeat(instanceId: string, role: string, metadata: Record<string, unknown> = {}): Promise<void> {
    await this.db.query(
      `insert into service_instances (instance_id, role, started_at, last_heartbeat_at, metadata)
       values ($1, $2, now(), now(), $3)
       on conflict (instance_id) do update
         set last_heartbeat_at = now(),
             role = excluded.role,
             metadata = excluded.metadata`,
      [instanceId, role, JSON.stringify(metadata)],
    );
  }

  async list(): Promise<ServiceInstance[]> {
    const result = await this.db.query<{
      instance_id: string;
      role: string;
      started_at: Date;
      last_heartbeat_at: Date;
      metadata: Record<string, unknown>;
    }>(
      `select instance_id, role, started_at, last_heartbeat_at, metadata
         from service_instances
        where last_heartbeat_at >= now() - interval '5 minutes'
        order by last_heartbeat_at desc`,
    );
    return result.rows.map((row) => ({
      instanceId: row.instance_id,
      role: row.role,
      startedAt: row.started_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      metadata: row.metadata ?? {},
    }));
  }
}
