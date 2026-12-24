import type { Queryable } from "../pool.js";

/**
 * Retailer browser sessions.
 *
 * A session is the bookkeeping row for one persistent Chromium profile that
 * belongs to one owner (the authenticated Price Track key) and one retailer
 * domain. The row holds ids, timestamps, counts and health — never a cookie,
 * a token or a storage value. The session material itself is the profile
 * directory plus its encrypted snapshot under BROWSER_STORAGE_DIR.
 *
 * Ownership is enforced in every query that can be reached from the API: a
 * session belonging to one owner is invisible (not found) to another.
 */

export type SessionHealth = "new" | "healthy" | "expired" | "needs_interaction" | "failed" | "retired";
export type CleanupState = "none" | "pending" | "cleaned";

export interface BrowserSession {
  id: string;
  sessionId: string;
  ownerId: string;
  retailerDomain: string;
  profileId: string;
  health: SessionHealth;
  cookiesAvailable: boolean;
  storageAvailable: boolean;
  cookieCount: number;
  originCount: number;
  createdAt: Date;
  lastSuccessfulNavigationAt: Date | null;
  lastUsedAt: Date | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  expiresAt: Date | null;
  cleanupState: CleanupState;
  cleanedAt: Date | null;
  metadata: Record<string, unknown>;
  updatedAt: Date;
}

interface SessionRow {
  id: string;
  session_id: string;
  owner_id: string;
  retailer_domain: string;
  profile_id: string;
  health: SessionHealth;
  cookies_available: boolean;
  storage_available: boolean;
  cookie_count: number;
  origin_count: number;
  created_at: Date;
  last_successful_navigation_at: Date | null;
  last_used_at: Date | null;
  last_error_code: string | null;
  last_error_message: string | null;
  expires_at: Date | null;
  cleanup_state: CleanupState;
  cleaned_at: Date | null;
  metadata: Record<string, unknown>;
  updated_at: Date;
}

const COLUMNS = `
  id, session_id, owner_id, retailer_domain, profile_id, health,
  cookies_available, storage_available, cookie_count, origin_count,
  created_at, last_successful_navigation_at, last_used_at,
  last_error_code, last_error_message, expires_at,
  cleanup_state, cleaned_at, metadata, updated_at
`;

export function mapSession(row: SessionRow): BrowserSession {
  return {
    id: row.id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    retailerDomain: row.retailer_domain,
    profileId: row.profile_id,
    health: row.health,
    cookiesAvailable: row.cookies_available,
    storageAvailable: row.storage_available,
    cookieCount: row.cookie_count,
    originCount: row.origin_count,
    createdAt: row.created_at,
    lastSuccessfulNavigationAt: row.last_successful_navigation_at,
    lastUsedAt: row.last_used_at,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    expiresAt: row.expires_at,
    cleanupState: row.cleanup_state,
    cleanedAt: row.cleaned_at,
    metadata: row.metadata ?? {},
    updatedAt: row.updated_at,
  };
}

export interface CreateSessionInput {
  sessionId: string;
  ownerId: string;
  retailerDomain: string;
  profileId: string;
  expiresAt: Date;
  metadata?: Record<string, unknown>;
}

export interface ListSessionsOptions {
  ownerId?: string;
  domain?: string;
  health?: SessionHealth;
  includeRetired?: boolean;
  limit?: number;
  offset?: number;
}

/** Health states that mean the session can still be used for an execution. */
export const USABLE_HEALTH: SessionHealth[] = ["new", "healthy"];

export class SessionRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Creates a session, or returns the existing one when this owner already has
   * a profile for this retailer. The unique index on (owner_id, profile_id) is
   * what makes this race-safe: two concurrent creates cannot both win.
   */
  async createSession(input: CreateSessionInput): Promise<{ session: BrowserSession; created: boolean }> {
    const inserted = await this.db.query<SessionRow>(
      `insert into browser_sessions (session_id, owner_id, retailer_domain, profile_id, health, expires_at, metadata)
       values ($1, $2, $3, $4, 'new', $5, $6)
       on conflict (owner_id, profile_id) do nothing
       returning ${COLUMNS}`,
      [input.sessionId, input.ownerId, input.retailerDomain, input.profileId, input.expiresAt, JSON.stringify(input.metadata ?? {})],
    );
    if (inserted.rows[0]) return { session: mapSession(inserted.rows[0]), created: true };

    const existing = await this.getSessionByOwner(input.ownerId, { profileId: input.profileId });
    if (!existing) throw new Error("session insert conflicted but no existing session was found");
    return { session: existing, created: false };
  }

  /** Unscoped lookup by session id. Internal: callers that serve a user must use getSessionForOwner. */
  async getSessionById(sessionId: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(`select ${COLUMNS} from browser_sessions where session_id = $1`, [sessionId]);
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /** Owner-scoped lookup: the session is invisible (null) to any other owner. */
  async getSessionForOwner(sessionId: string, ownerId: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions where session_id = $1 and owner_id = $2`,
      [sessionId, ownerId],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /**
   * An owner's session for a retailer (or for a profile). Used to find an
   * active session before creating another, and to bind a monitor.
   */
  async getSessionByOwner(
    ownerId: string,
    options: { domain?: string; profileId?: string; activeOnly?: boolean } = {},
  ): Promise<BrowserSession | null> {
    const params: unknown[] = [ownerId];
    const clauses: string[] = ["owner_id = $1"];
    if (options.domain) {
      params.push(options.domain);
      clauses.push(`retailer_domain = $${params.length}`);
    }
    if (options.profileId) {
      params.push(options.profileId);
      clauses.push(`profile_id = $${params.length}`);
    }
    if (options.activeOnly) clauses.push("health <> 'retired'");
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions where ${clauses.join(" and ")}
       order by created_at desc limit 1`,
      params,
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  async listSessions(options: ListSessionsOptions = {}): Promise<BrowserSession[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (options.ownerId) {
      params.push(options.ownerId);
      clauses.push(`owner_id = $${params.length}`);
    }
    if (options.domain) {
      params.push(options.domain);
      clauses.push(`retailer_domain = $${params.length}`);
    }
    if (options.health) {
      params.push(options.health);
      clauses.push(`health = $${params.length}`);
    }
    if (!options.includeRetired) clauses.push("health <> 'retired'");
    const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
    params.push(options.limit ?? 50);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const offsetIndex = params.length;
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions ${where}
       order by created_at desc limit $${limitIndex} offset $${offsetIndex}`,
      params,
    );
    return result.rows.map(mapSession);
  }

  async updateSessionHealth(
    sessionId: string,
    update: { health: SessionHealth; errorCode?: string | null; errorMessage?: string | null },
  ): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set health = $2,
              last_error_code = coalesce($3, last_error_code),
              last_error_message = coalesce($4, last_error_message),
              updated_at = now()
        where session_id = $1 returning ${COLUMNS}`,
      [sessionId, update.health, update.errorCode ?? null, update.errorMessage ?? null],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  async updateLastUsed(sessionId: string, at?: Date): Promise<void> {
    await this.db.query(
      `update browser_sessions set last_used_at = coalesce($2, now()), updated_at = now() where session_id = $1`,
      [sessionId, at ?? null],
    );
  }

  /**
   * Records a successful navigation: refreshes the expiry, marks the session
   * healthy, clears the last error and stores the (count-only) storage summary.
   */
  async updateLastSuccessfulNavigation(
    sessionId: string,
    update: {
      at?: Date;
      cookieCount: number;
      originCount: number;
      storageAvailable: boolean;
      expiresAt: Date;
      metadata?: Record<string, unknown>;
    },
  ): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set last_successful_navigation_at = coalesce($2, now()),
              last_used_at = coalesce($2, now()),
              cookies_available = $3 > 0,
              cookie_count = $3,
              origin_count = $4,
              storage_available = $5,
              health = case when health in ('new', 'healthy', 'needs_interaction') then 'healthy' else health end,
              last_error_code = null,
              last_error_message = null,
              expires_at = $6,
              metadata = coalesce($7::jsonb, metadata),
              updated_at = now()
        where session_id = $1 returning ${COLUMNS}`,
      [
        sessionId,
        update.at ?? null,
        update.cookieCount,
        update.originCount,
        update.storageAvailable,
        update.expiresAt,
        update.metadata ? JSON.stringify(update.metadata) : null,
      ],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /**
   * Renews a session: gives it a fresh expiry, clears any intervention/error
   * state and marks it healthy again. Owner-scoped: another owner's session
   * cannot be renewed.
   */
  async renewSession(sessionId: string, ownerId: string, expiresAt: Date): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set health = 'healthy', expires_at = $3, cleanup_state = 'none', cleaned_at = null,
              last_error_code = null, last_error_message = null, updated_at = now()
        where session_id = $1 and owner_id = $2 and health <> 'retired'
        returning ${COLUMNS}`,
      [sessionId, ownerId, expiresAt],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /**
   * Retires a session: it can no longer be used, and its profile directory is
   * queued for cleanup. Idempotent: retiring a retired session returns it.
   */
  async retireSession(sessionId: string, ownerId: string, reason?: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set health = 'retired',
              cleanup_state = case when cleanup_state = 'cleaned' then 'cleaned' else 'pending' end,
              last_error_message = coalesce($3, last_error_message),
              updated_at = now()
        where session_id = $1 and owner_id = $2
        returning ${COLUMNS}`,
      [sessionId, ownerId, reason ?? null],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /** Records that a human must complete an interaction before the session can be used. */
  async markInterventionRequired(sessionId: string, reason: string, errorCode?: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set health = 'needs_interaction',
              last_error_code = coalesce($3, last_error_code),
              last_error_message = $2,
              updated_at = now()
        where session_id = $1 and health <> 'retired'
        returning ${COLUMNS}`,
      [sessionId, reason, errorCode ?? null],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  async markCleanupPending(sessionId: string, reason?: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set cleanup_state = 'pending',
              last_error_message = coalesce($2, last_error_message),
              updated_at = now()
        where session_id = $1 and cleanup_state <> 'cleaned'
        returning ${COLUMNS}`,
      [sessionId, reason ?? null],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /** Marks the profile directory as removed. */
  async markCleanupComplete(sessionId: string): Promise<BrowserSession | null> {
    const result = await this.db.query<SessionRow>(
      `update browser_sessions
          set cleanup_state = 'cleaned', cleaned_at = now(), cookies_available = false,
              storage_available = false, cookie_count = 0, origin_count = 0, updated_at = now()
        where session_id = $1 returning ${COLUMNS}`,
      [sessionId],
    );
    const row = result.rows[0];
    return row ? mapSession(row) : null;
  }

  /** Sessions whose expiry has passed but which have not been retired/cleaned. */
  async findExpiredSessions(now: Date, limit = 100): Promise<BrowserSession[]> {
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions
        where expires_at is not null and expires_at <= $1
          and health <> 'retired' and cleanup_state <> 'cleaned'
        order by expires_at asc limit $2`,
      [now, limit],
    );
    return result.rows.map(mapSession);
  }

  /** Sessions that have not been used (or created) since `cutoff`. */
  async findUnusedSessions(cutoff: Date, limit = 100): Promise<BrowserSession[]> {
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions
        where coalesce(last_used_at, created_at) < $1
          and cleanup_state <> 'cleaned'
        order by coalesce(last_used_at, created_at) asc limit $2`,
      [cutoff, limit],
    );
    return result.rows.map(mapSession);
  }

  /** Sessions queued for cleanup (retired or expired) — the cleanup sweep's input. */
  async findCleanupPending(limit = 100): Promise<BrowserSession[]> {
    const result = await this.db.query<SessionRow>(
      `select ${COLUMNS} from browser_sessions
        where cleanup_state = 'pending' order by updated_at asc limit $1`,
      [limit],
    );
    return result.rows.map(mapSession);
  }

  /**
   * Counts by health. Pass an owner id to scope the counts to one owner; the
   * session list endpoint always does, so one user never learns another's
   * session inventory.
   */
  async countByHealth(ownerId?: string): Promise<Record<string, number>> {
    const result = ownerId
      ? await this.db.query<{ health: string; count: string }>(
          `select health, count(*)::text as count from browser_sessions where owner_id = $1 group by health`,
          [ownerId],
        )
      : await this.db.query<{ health: string; count: string }>(
          `select health, count(*)::text as count from browser_sessions group by health`,
        );
    const counts: Record<string, number> = {};
    for (const row of result.rows) counts[row.health] = Number(row.count);
    return counts;
  }
}
