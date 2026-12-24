import { createHash } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { BrowserEngine, NavigationSnapshot } from "../browser/navigator.js";
import { isValidProfileId } from "../browser/profile-store.js";
import { newSessionId } from "../domain/ids.js";
import type { BrowserSession, SessionRepository } from "../db/repositories/sessions.js";

/**
 * The retailer session manager.
 *
 * A session is one persistent Chromium profile for one owner and one retailer.
 * This service owns the lifecycle around that profile: creating it, wandering
 * the browser to the retailer once on the user's explicit request so cookies
 * and consent are established, tracking health and expiry, renewing it,
 * retiring it and deleting the stored profile.
 *
 * What it does NOT do: acquire cookies or credentials from a user's unrelated
 * browser session, or reuse a profile across owners. A profile id is derived
 * from (owner, retailer) so two users can never collide on one directory, and
 * every API-facing method is owner-scoped.
 */

export interface SessionInteractionSummary {
  /** True when the browser actually navigated for this call. */
  performed: boolean;
  classification: string | null;
  httpStatus: number | null;
  consentAccepted: boolean;
  cookieCount: number;
  originCount: number;
  /** True when a human must intervene (challenge, login wall, block). */
  requiresInteraction: boolean;
  errorCode: string | null;
  reason: string | null;
  blockedCode?: string | null;
}

export interface CreateSessionResult {
  session: BrowserSession;
  created: boolean;
  interaction: SessionInteractionSummary | null;
}

export interface SessionManagerDeps {
  config: AppConfig;
  logger: Logger;
  sessions: SessionRepository;
  browser: BrowserEngine;
  now?: () => Date;
}

/**
 * Deterministic profile id for one owner + retailer. Hashing keeps the value
 * inside the safe profile-id alphabet, means the same owner always reuses the
 * same directory across restarts, and makes accidental sharing between two
 * owners impossible.
 */
export function deriveProfileId(ownerId: string, domain: string): string {
  const digest = createHash("sha256").update(`${ownerId}|${domain.toLowerCase()}`, "utf8").digest("hex").slice(0, 24);
  const profileId = `prof_${digest}`;
  if (!isValidProfileId(profileId)) throw new Error(`derived an invalid profile id: ${profileId}`);
  return profileId;
}

/** Sessions in these states cannot be used for an execution without renewal. */
const UNUSABLE_HEALTH = new Set(["expired", "needs_interaction", "failed", "retired"]);

export class SessionManager {
  constructor(private readonly deps: SessionManagerDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private get ttlSeconds(): number {
    return this.deps.config.browser.sessionTtlSeconds;
  }

  private expiryFromNow(): Date {
    return new Date(this.now().getTime() + this.ttlSeconds * 1000);
  }

  /**
   * Creates a session for an owner and retailer, or returns the existing
   * usable one. Creating a session is always an explicit user action: the
   * caller has supplied the URL to visit, and this method opens the browser
   * there once so cookies and consent are established.
   */
  async createSession(input: {
    ownerId: string;
    domain: string;
    startUrl: string;
    metadata?: Record<string, unknown>;
  }): Promise<CreateSessionResult> {
    const domain = input.domain.toLowerCase();
    const existing = await this.deps.sessions.getSessionByOwner(input.ownerId, { domain, activeOnly: true });
    if (existing && this.isUsable(existing)) {
      return { session: existing, created: false, interaction: null };
    }

    const profileId = deriveProfileId(input.ownerId, domain);
    const sessionId = newSessionId();
    const metadata = {
      ...(input.metadata ?? {}),
      // The page the user asked us to open. Renewal visits it again, so the
      // renewal is the same explicitly initiated interaction as the creation.
      startUrl: input.startUrl,
    };

    // Prepare the profile directory before the row is written, so a session
    // never exists without storage behind it.
    const store = this.deps.browser.profileStore;
    if (!store) throw new Error("persistent browser storage is not configured");
    if (!isValidProfileId(profileId)) throw new Error("invalid profile identifier");
    await store.ensure(profileId);

    const { session, created } = await this.deps.sessions.createSession({
      sessionId,
      ownerId: input.ownerId,
      retailerDomain: domain,
      profileId,
      expiresAt: this.expiryFromNow(),
      metadata,
    });

    if (!created) {
      // Another request created the session first; return what exists.
      return { session, created: false, interaction: null };
    }

    this.deps.logger.info({ sessionId: session.sessionId, ownerId: session.ownerId, domain }, "browser session created");
    const interaction = await this.establish(session, input.startUrl);
    const updated = (await this.deps.sessions.getSessionById(session.sessionId)) ?? session;
    return { session: updated, created: true, interaction };
  }

  /**
   * Performs the explicitly initiated browser interaction for a session: opens
   * the retailer page in the session's persistent profile, accepting ordinary
   * consent, and records the outcome. Never solves a challenge.
   */
  private async establish(session: BrowserSession, url: string): Promise<SessionInteractionSummary> {
    const summary: SessionInteractionSummary = {
      performed: false,
      classification: null,
      httpStatus: null,
      consentAccepted: false,
      cookieCount: session.cookieCount,
      originCount: session.originCount,
      requiresInteraction: false,
      errorCode: null,
      reason: null,
    };

    let snapshot: NavigationSnapshot;
    try {
      snapshot = await this.deps.browser.navigate(url, {
        profileId: session.profileId,
        // Establishing a session is about cookies and consent, not a price.
        priceSelectors: [],
        waitForSelectors: [],
      });
      summary.performed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      summary.errorCode = "BROWSER_UNAVAILABLE";
      summary.reason = message.slice(0, 300);
      summary.requiresInteraction = true;
      await this.deps.sessions.updateSessionHealth(session.sessionId, {
        health: "failed",
        errorCode: "BROWSER_UNAVAILABLE",
        errorMessage: summary.reason,
      });
      this.deps.logger.warn({ sessionId: session.sessionId, err: summary.reason }, "session interaction failed to start the browser");
      return summary;
    }

    summary.classification = snapshot.classification.kind;
    summary.httpStatus = snapshot.httpStatus;
    summary.consentAccepted = snapshot.interaction?.consentAccepted ?? false;
    summary.blockedCode = snapshot.blockedCode ?? null;

    const outcome = this.classifyInteraction(snapshot);
    summary.requiresInteraction = outcome.requiresInteraction;
    summary.errorCode = outcome.errorCode ?? null;
    summary.reason = outcome.reason;

    if (outcome.requiresInteraction) {
      // A challenge or login wall is recorded, never worked around.
      await this.deps.sessions.markInterventionRequired(
        session.sessionId,
        outcome.reason ?? "human interaction is required",
        outcome.errorCode ?? undefined,
      );
      return summary;
    }

    const material = snapshot.session;
    if (material) {
      summary.cookieCount = material.cookieCount;
      summary.originCount = material.originCount;
    }
    await this.deps.sessions.updateLastSuccessfulNavigation(session.sessionId, {
      at: this.now(),
      cookieCount: summary.cookieCount,
      originCount: summary.originCount,
      storageAvailable: summary.originCount > 0,
      expiresAt: this.expiryFromNow(),
    });
    return summary;
  }

  /** Maps a page classification onto a session outcome. */
  private classifyInteraction(snapshot: NavigationSnapshot): {
    requiresInteraction: boolean;
    errorCode: string | null;
    reason: string | null;
  } {
    const kind = snapshot.classification.kind;
    if (snapshot.blockedCode) {
      return { requiresInteraction: false, errorCode: snapshot.blockedCode, reason: snapshot.classification.reason };
    }
    if (kind === "captcha") {
      return { requiresInteraction: true, errorCode: "CAPTCHA_REQUIRED", reason: snapshot.classification.reason };
    }
    if (kind === "auth_required") {
      return { requiresInteraction: true, errorCode: "AUTHENTICATION_REQUIRED", reason: snapshot.classification.reason };
    }
    if (kind === "access_denied") {
      return { requiresInteraction: true, errorCode: "ACCESS_RESTRICTED", reason: snapshot.classification.reason };
    }
    if (kind === "rate_limited") {
      return { requiresInteraction: false, errorCode: "RATE_LIMITED", reason: snapshot.classification.reason };
    }
    if (kind === "not_found") {
      return { requiresInteraction: false, errorCode: "NOT_FOUND", reason: snapshot.classification.reason };
    }
    if (kind === "server_error") {
      return { requiresInteraction: false, errorCode: "HTTP_ERROR", reason: snapshot.classification.reason };
    }
    return { requiresInteraction: false, errorCode: null, reason: null };
  }

  /** True when a session can be used for an execution right now. */
  isUsable(session: BrowserSession, at: Date = this.now()): boolean {
    if (session.health === "retired") return false;
    if (UNUSABLE_HEALTH.has(session.health)) return false;
    if (session.expiresAt && session.expiresAt.getTime() <= at.getTime()) return false;
    return true;
  }

  /**
   * Validates a session for use by an execution: owner-scoped, health-checked,
   * expiry-checked and profile-checked. Any failure is recorded on the session
   * so the next read sees why.
   */
  async validateSession(sessionId: string, ownerId: string): Promise<{
    session: BrowserSession | null;
    usable: boolean;
    reason: string | null;
    errorCode: string | null;
  }> {
    const session = await this.deps.sessions.getSessionForOwner(sessionId, ownerId);
    if (!session) return { session: null, usable: false, reason: "session not found for this owner", errorCode: "NOT_FOUND_RESOURCE" };
    if (session.health === "retired") {
      return { session, usable: false, reason: "the session was retired", errorCode: "CONFLICT" };
    }
    if (session.health === "needs_interaction") {
      return { session, usable: false, reason: session.lastErrorMessage ?? "human interaction is required", errorCode: "CAPTCHA_REQUIRED" };
    }
    if (session.expiresAt && session.expiresAt.getTime() <= this.now().getTime()) {
      const updated = await this.deps.sessions.updateSessionHealth(session.sessionId, {
        health: "expired",
        errorCode: "SESSION_EXPIRED",
        errorMessage: "the session expired without a successful navigation",
      });
      return { session: updated ?? session, usable: false, reason: "the session expired", errorCode: "SESSION_EXPIRED" };
    }
    const store = this.deps.browser.profileStore;
    if (store) {
      const inspection = await store.inspect(session.profileId);
      if (!inspection.exists) {
        const updated = await this.deps.sessions.updateSessionHealth(session.sessionId, {
          health: "failed",
          errorCode: "SESSION_PROFILE_MISSING",
          errorMessage: "the browser profile for this session is missing from storage",
        });
        return { session: updated ?? session, usable: false, reason: "the browser profile is missing", errorCode: "SESSION_PROFILE_MISSING" };
      }
    }
    return { session, usable: true, reason: null, errorCode: null };
  }

  /** Records that an execution used this session and what the page looked like. */
  async recordExecution(
    sessionId: string,
    snapshot: NavigationSnapshot,
    at: Date = this.now(),
  ): Promise<BrowserSession | null> {
    const session = await this.deps.sessions.getSessionById(sessionId);
    if (!session) return null;

    if (snapshot.blockedCode) {
      return this.deps.sessions.updateSessionHealth(sessionId, {
        health: "failed",
        errorCode: snapshot.blockedCode,
        errorMessage: snapshot.classification.reason,
      });
    }
    const kind = snapshot.classification.kind;
    if (kind === "captcha") {
      return this.deps.sessions.markInterventionRequired(sessionId, snapshot.classification.reason, "CAPTCHA_REQUIRED");
    }
    if (kind === "auth_required") {
      return this.deps.sessions.markInterventionRequired(sessionId, snapshot.classification.reason, "AUTHENTICATION_REQUIRED");
    }
    if (kind === "access_denied") {
      return this.deps.sessions.markInterventionRequired(sessionId, snapshot.classification.reason, "ACCESS_RESTRICTED");
    }
    if (kind === "rate_limited" || kind === "server_error") {
      return this.deps.sessions.updateSessionHealth(sessionId, {
        health: "healthy",
        errorCode: kind === "rate_limited" ? "RATE_LIMITED" : "HTTP_ERROR",
        errorMessage: snapshot.classification.reason,
      });
    }

    // A page was read: the session is healthy and its expiry is refreshed.
    const material = snapshot.session;
    return this.deps.sessions.updateLastSuccessfulNavigation(sessionId, {
      at,
      cookieCount: material?.cookieCount ?? session.cookieCount,
      originCount: material?.originCount ?? session.originCount,
      storageAvailable: (material?.originCount ?? session.originCount) > 0,
      expiresAt: new Date(at.getTime() + this.ttlSeconds * 1000),
    });
  }

  /** Renews a session: a fresh explicit browser interaction plus a new expiry. */
  async renewSession(sessionId: string, ownerId: string): Promise<{
    session: BrowserSession | null;
    interaction: SessionInteractionSummary | null;
    error: "NOT_FOUND_RESOURCE" | "CONFLICT" | null;
  }> {
    const existing = await this.deps.sessions.getSessionForOwner(sessionId, ownerId);
    if (!existing) return { session: null, interaction: null, error: "NOT_FOUND_RESOURCE" };
    if (existing.health === "retired") return { session: existing, interaction: null, error: "CONFLICT" };

    const renewed = await this.deps.sessions.renewSession(sessionId, ownerId, this.expiryFromNow());
    if (!renewed) return { session: existing, interaction: null, error: "CONFLICT" };

    const startUrl = typeof renewed.metadata?.startUrl === "string" ? renewed.metadata.startUrl : null;
    if (!startUrl) return { session: renewed, interaction: null, error: null };

    this.deps.logger.info({ sessionId, ownerId }, "browser session renewal started");
    const interaction = await this.establish(renewed, startUrl);
    const updated = (await this.deps.sessions.getSessionById(sessionId)) ?? renewed;
    return { session: updated, interaction, error: null };
  }

  /** Retires a session: unusable from now on, and its profile queued for removal. */
  async retireSession(sessionId: string, ownerId: string, reason?: string): Promise<BrowserSession | null> {
    const session = await this.deps.sessions.getSessionForOwner(sessionId, ownerId);
    if (!session) return null;
    const retired = await this.deps.sessions.retireSession(sessionId, ownerId, reason);
    // Release the profile from the browser engine if it was open.
    await this.deps.browser.closeProfile(session.profileId).catch(() => {});
    this.deps.logger.info({ sessionId, ownerId, profileId: session.profileId }, "browser session retired");
    return retired;
  }

  /**
   * Removes the stored profile for a session and records that it is gone.
   * Safe to call more than once: an already-cleaned session is returned as-is.
   */
  async cleanupSession(sessionId: string, ownerId?: string): Promise<BrowserSession | null> {
    const session = ownerId
      ? await this.deps.sessions.getSessionForOwner(sessionId, ownerId)
      : await this.deps.sessions.getSessionById(sessionId);
    if (!session) return null;
    if (session.cleanupState === "cleaned") return session;

    await this.deps.browser.closeProfile(session.profileId).catch(() => {});
    const store = this.deps.browser.profileStore;
    if (store) await store.remove(session.profileId);
    const cleaned = await this.deps.sessions.markCleanupComplete(sessionId);
    this.deps.logger.info({ sessionId, profileId: session.profileId }, "browser session profile cleaned up");
    return cleaned;
  }

  /**
   * Periodic sweep: expire sessions whose expiry has passed, remove profiles
   * that are queued for cleanup, and retire sessions unused beyond retention.
   * Returns counts for logging and tests.
   */
  async sweep(): Promise<{ expired: number; cleaned: number; retired: number }> {
    const now = this.now();
    let expired = 0;
    let cleaned = 0;
    let retired = 0;

    for (const session of await this.deps.sessions.findExpiredSessions(now)) {
      if (session.health === "expired") continue;
      await this.deps.sessions.updateSessionHealth(session.sessionId, {
        health: "expired",
        errorCode: "SESSION_EXPIRED",
        errorMessage: "the session expired without a successful navigation",
      });
      expired += 1;
    }

    for (const session of await this.deps.sessions.findCleanupPending()) {
      if (session.health === "retired" || session.health === "expired") {
        await this.cleanupSession(session.sessionId);
        cleaned += 1;
      }
    }

    const retentionMs = this.deps.config.browser.profileRetentionSeconds * 1000;
    const cutoff = new Date(now.getTime() - retentionMs);
    for (const session of await this.deps.sessions.findUnusedSessions(cutoff)) {
      if (session.health === "retired") continue;
      await this.retireSession(session.sessionId, session.ownerId, "unused beyond the configured retention window");
      await this.cleanupSession(session.sessionId);
      retired += 1;
    }

    // Drop any profile directory that no session references any more.
    const store = this.deps.browser.profileStore;
    if (store) {
      const known = new Set((await this.deps.sessions.listSessions({ includeRetired: true, limit: 5000 })).map((s) => s.profileId));
      const removed = await store.prune(known, { olderThanMs: retentionMs });
      cleaned += removed.length;
    }

    return { expired, cleaned, retired };
  }
}
