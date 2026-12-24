import type {
  ExecutionRecord,
  MonitorRecord,
  OutboundEventRecord,
  PriceCandidate,
} from "../domain/types.js";
import type { PriceObservation } from "../db/repositories/observations.js";
import type { BrowserSession } from "../db/repositories/sessions.js";

/**
 * Response shaping.
 *
 * Repositories return camelCase domain records with Date objects; these helpers
 * turn them into the JSON the API promises (ISO-8601 UTC timestamps, numeric
 * price/confidence, no internal lease bookkeeping in list responses).
 */

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

/** The registration response, and the shape used for a single monitor. */
export function presentMonitor(monitor: MonitorRecord) {
  return {
    monitorId: monitor.id,
    productId: monitor.productId,
    productName: monitor.productName,
    url: monitor.url,
    domain: monitor.domain,
    status: monitor.status,
    enabled: monitor.enabled,
    frequencySeconds: monitor.frequencySeconds,
    acceptedFrequencySeconds: monitor.frequencySeconds,
    currency: monitor.currency,
    callbackUrl: monitor.callbackUrl,
    extraction: monitor.extraction,
    metadata: monitor.metadata,
    registeredAt: monitor.registeredAt.toISOString(),
    updatedAt: monitor.updatedAt.toISOString(),
    nextRunAt: iso(monitor.nextRunAt),
    lastRunAt: iso(monitor.lastRunAt),
    lastStatus: monitor.lastStatus,
    lastErrorCode: monitor.lastErrorCode,
    consecutiveFailures: monitor.consecutiveFailures,
    pausedAt: iso(monitor.pausedAt),
    deletedAt: iso(monitor.deletedAt),
    sessionId: monitor.sessionId,
    interventionRequired: monitor.interventionRequired,
    interventionReason: monitor.interventionReason,
    interventionAt: iso(monitor.interventionAt),
  };
}

/** Compact list item: everything an operator needs to see one row of a table. */
export function presentMonitorSummary(monitor: MonitorRecord) {
  return {
    monitorId: monitor.id,
    productId: monitor.productId,
    productName: monitor.productName,
    url: monitor.url,
    domain: monitor.domain,
    status: monitor.status,
    enabled: monitor.enabled,
    frequencySeconds: monitor.frequencySeconds,
    currency: monitor.currency,
    nextRunAt: iso(monitor.nextRunAt),
    lastRunAt: iso(monitor.lastRunAt),
    lastStatus: monitor.lastStatus,
    lastErrorCode: monitor.lastErrorCode,
    consecutiveFailures: monitor.consecutiveFailures,
    registeredAt: monitor.registeredAt.toISOString(),
    sessionId: monitor.sessionId,
    interventionRequired: monitor.interventionRequired,
  };
}

const numberOrNull = (value: string | null): number | null => (value === null ? null : Number(value));

/**
 * A browser session, as the API sees it.
 *
 * Only bookkeeping leaves the service: ids, the retailer domain, health,
 * timestamps and *counts* of stored cookies/origins. Cookie values, storage
 * contents, the encryption key and the profile directory path are never part of
 * this shape — see docs/SECURITY.md.
 */
export function presentSession(session: BrowserSession) {
  return {
    sessionId: session.sessionId,
    retailerDomain: session.retailerDomain,
    profileId: session.profileId,
    health: session.health,
    cookiesAvailable: session.cookiesAvailable,
    storageAvailable: session.storageAvailable,
    cookieCount: session.cookieCount,
    originCount: session.originCount,
    createdAt: session.createdAt.toISOString(),
    lastSuccessfulNavigationAt: iso(session.lastSuccessfulNavigationAt),
    lastUsedAt: iso(session.lastUsedAt),
    lastErrorCode: session.lastErrorCode,
    lastErrorMessage: session.lastErrorMessage,
    expiresAt: iso(session.expiresAt),
    cleanupState: session.cleanupState,
    cleanedAt: iso(session.cleanedAt),
    metadata: session.metadata,
    updatedAt: session.updatedAt.toISOString(),
  };
}

export function presentExecution(execution: ExecutionRecord) {
  return {
    executionId: execution.id,
    monitorId: execution.monitorId,
    trigger: execution.trigger,
    status: execution.status,
    attempt: execution.attempt,
    scheduledFor: execution.scheduledFor.toISOString(),
    availableAt: execution.availableAt.toISOString(),
    startedAt: iso(execution.startedAt),
    finishedAt: iso(execution.finishedAt),
    durationMs: execution.durationMs,
    httpStatus: execution.httpStatus,
    errorCode: execution.errorCode,
    errorMessage: execution.errorMessage,
    price: numberOrNull(execution.price),
    currency: execution.currency,
    availability: execution.availability,
    confidence: numberOrNull(execution.confidence),
    extractionMethod: execution.extractionMethod,
    sourceUrl: execution.sourceUrl,
    strategy: execution.strategy,
    observationId: execution.observationId,
    diagnostics: execution.diagnostics,
    createdAt: execution.createdAt.toISOString(),
  };
}

export function presentObservation(observation: PriceObservation) {
  return {
    observationId: observation.id,
    monitorId: observation.monitorId,
    executionId: observation.executionId,
    productId: observation.productId,
    price: Number(observation.price),
    currency: observation.currency,
    priceType: observation.priceType,
    rrp: observation.rrp === null ? null : Number(observation.rrp),
    availability: observation.availability,
    confidence: Number(observation.confidence),
    extractionMethod: observation.extractionMethod,
    sourceUrl: observation.sourceUrl,
    observedAt: observation.observedAt.toISOString(),
    productTitle: observation.productTitle,
    candidates: presentCandidates(observation.candidates),
  };
}

function presentCandidates(candidates: PriceCandidate[]) {
  return candidates.map((candidate) => ({
    amount: candidate.amount,
    currency: candidate.currency,
    method: candidate.method,
    raw: candidate.raw,
    confidence: candidate.confidence,
    priceType: candidate.priceType,
    eligible: candidate.eligible,
    reason: candidate.reason,
  }));
}

export function presentEvent(event: OutboundEventRecord) {
  return {
    eventId: event.id,
    sequence: event.sequence,
    eventType: event.eventType,
    executionId: event.executionId,
    monitorId: event.monitorId,
    productId: event.productId,
    deliveryStatus: event.deliveryStatus,
    createdAt: event.createdAt.toISOString(),
    payload: event.payload,
  };
}
