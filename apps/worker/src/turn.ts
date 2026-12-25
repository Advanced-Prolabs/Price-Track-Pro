import { randomUUID } from "node:crypto";
import type pg from "pg";
import { searchFromEnv } from "./research";

/** Seconds without a sign of life after which another tracker may take over. */
export const LEASE = 45;

/** What this version can do besides ordinary checks. The database gives such work only to a tracker that says so. */
const able = (s: { features?: string[] }) => ({ ...s, features: [...(s.features ?? []), "elsewhere"], search: searchFromEnv(process.env)?.name ?? null });

/**
 * Only one tracker works at a time, wherever each one runs. A visible browser session lives in one tracker's price
 * reader, so two trackers taking turns would break it. The heartbeat row is the lease: it runs out by itself when a
 * computer sleeps, is switched off or loses its connection, and a stopped tracker removes it at once.
 */
export class Turn {
  private until = 0;
  constructor(private db: Pick<pg.Pool, "query">, readonly id = `worker-${randomUUID()}`, private clock: () => number = Date.now) {}

  /** False as soon as the lease could have run out, before the database has even been asked. */
  get mine() { return this.clock() < this.until; }

  /** Call every few seconds. Keeps the lease, takes a free one, or gives way. */
  async renew(version: string | null, stats: object): Promise<boolean> {
    const held = this.mine, asked = this.clock();
    if (!held && (await this.others(false))) { await this.release(); return false; }
    // A lease that is taken again counts from now, so a computer waking up never outranks the one that took over.
    await this.db.query(`insert into worker_heartbeats values ($1, 'tracker', $2, clock_timestamp(), clock_timestamp(), $3)
      on conflict (worker_id) do update set last_seen_at = clock_timestamp(), stats = excluded.stats, started_at = case when $4 then worker_heartbeats.started_at else clock_timestamp() end`, [this.id, version, JSON.stringify(able(stats)), held]);
    // Two that started in the same moment both see each other here, and the later one gives way.
    if (await this.others(true)) { await this.release(); return false; }
    this.until = asked + LEASE * 1000 - 5000;
    return true;
  }

  async release() { this.until = 0; await this.db.query(`delete from worker_heartbeats where worker_id = $1`, [this.id]); }

  private async others(earlier: boolean) {
    return (await this.db.query(`select exists (select 1 from worker_heartbeats o where kind = 'tracker' and worker_id <> $1 and last_seen_at > clock_timestamp() - make_interval(secs => $2)
      and (not $3 or (started_at, worker_id) < (select started_at, worker_id from worker_heartbeats where worker_id = $1))) as yes`, [this.id, LEASE, earlier])).rows[0].yes as boolean;
  }
}
