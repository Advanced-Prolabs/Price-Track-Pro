/**
 * Delivery policy: what a receiver's answer means, and whether to try again.
 *
 * This module is deliberately pure — no database, no network — so every rule
 * here can be unit-tested directly. The notifier is the only caller.
 *
 * Two receiver contracts are understood:
 *
 *   price_track  The main Price Track application. POST
 *                <api>/api/webhooks/prices/<supplierId> answers:
 *                  200 {result: "accepted" | "checked" | "noted", reason?, duplicate?}
 *                  400 {error: "not_json" | "unknown_event_type" | "bad_event_id" | "bad_status"}
 *                  401 {error: "signature_mismatch" | "clock_or_replay" | ...}
 *                  413 {error: "too_large"}
 *                  422 {result: "refused", reason: "unknown_product" | "bad_price" | ...}
 *                  429 {error: "rate_limited"}
 *                  500 {error: "try_again"}
 *                Only a 200 whose body names a positive result counts as delivered:
 *                a 200 that cannot be parsed, or that names no known result, is an
 *                invalid acknowledgement and is never treated as success.
 *
 *   generic      Any other callback URL: any 2xx with a body we do not parse.
 */

export type DestinationKind = "price_track" | "generic";

/** Why an attempt did not deliver. Persisted so failures are auditable. */
export type DeliveryFailureReason =
  | "timeout"
  | "connection_error"
  | "rate_limited"
  | "http_5xx"
  | "request_timeout"
  | "authentication_failed"
  | "invalid_acknowledgement"
  | "refused_by_receiver"
  | "invalid_payload"
  | "not_found"
  | "client_error"
  | "unsupported_event_type"
  | "destination_rejected"
  | "unknown";

/** Whether a failure may be retried at all. */
export type RetryDisposition = "retry" | "permanent";

export interface FailureClassification {
  reason: DeliveryFailureReason;
  disposition: RetryDisposition;
}

/**
 * What the receiver said.
 *
 *   accepted     The receiver took responsibility for the message.
 *   duplicate    The receiver had already processed this event id; delivery is
 *                still complete, and no second downstream effect is produced.
 *   refused      The receiver understood the message and rejected it for a
 *                reason that a retry cannot fix (bad price, wrong page, ...).
 *   invalid      The answer was not a valid acknowledgement. Never success.
 */
export interface Acknowledgement {
  kind: "accepted" | "duplicate" | "refused" | "invalid";
  result?: string;
  reason?: string;
  duplicate?: boolean;
}

const PRICE_TRACK_ACCEPTED = new Set(["accepted", "checked", "noted"]);

const ERROR_REASONS: Readonly<Record<string, string>> = {
  not_json: "not_json",
  unknown_event_type: "unknown_event_type",
  bad_event_id: "bad_event_id",
  bad_status: "bad_status",
  too_large: "too_large",
  rate_limited: "rate_limited",
  try_again: "try_again",
  unknown_connection: "unknown_connection",
  signature_missing: "signature_missing",
  signature_mismatch: "signature_mismatch",
  clock_or_replay: "clock_or_replay",
};

function parseJsonObject(body: string): Record<string, unknown> | null {
  if (body.trim().length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Reads the receiver's answer.
 *
 * `destinationKind` matters: the Price Track receiver's 200 is only an
 * acknowledgement when its body names a result, whereas a generic receiver's
 * 2xx is taken at face value.
 */
export function parseAcknowledgement(
  destinationKind: DestinationKind,
  responseStatus: number | null,
  responseBody: string,
): Acknowledgement {
  if (responseStatus === null) return { kind: "invalid", reason: "no_response" };

  const isSuccess = responseStatus >= 200 && responseStatus < 300;
  if (!isSuccess) {
    // The Price Track receiver answers a refusal with a non-2xx status and a
    // body that says why (`422 {result: "refused", reason: "wrong_page"}`).
    // The reason is kept so the failure is auditable and replayable with the
    // cause known, rather than collapsed into "http_422".
    const refusal = parseJsonObject(responseBody);
    if (refusal && str(refusal.result) === "refused") {
      return { kind: "refused", result: "refused", reason: str(refusal.reason) ?? `http_${responseStatus}` };
    }
    return { kind: "invalid", reason: `http_${responseStatus}` };
  }

  if (destinationKind === "generic") {
    return { kind: "accepted" };
  }

  const parsed = parseJsonObject(responseBody);
  if (!parsed) return { kind: "invalid", reason: "unparseable_acknowledgement" };

  const result = str(parsed.result);
  if (result === "refused") {
    return { kind: "refused", result, reason: str(parsed.reason) ?? "refused" };
  }
  if (result !== undefined && PRICE_TRACK_ACCEPTED.has(result)) {
    const duplicate = parsed.duplicate === true;
    return { kind: duplicate ? "duplicate" : "accepted", result, duplicate, reason: str(parsed.reason) };
  }
  const error = str(parsed.error);
  if (error !== undefined) {
    return { kind: "invalid", result: ERROR_REASONS[error] ?? error, reason: error };
  }
  return { kind: "invalid", reason: "unknown_result" };
}

/**
 * Classifies a non-success HTTP answer.
 *
 * Retryable: 408 (the receiver timed out reading our request), 429 (the
 * receiver is throttling: retry after the delay it asked for), 5xx (the
 * receiver failed to process the message). Permanent: 400/413/422 (the message
 * itself is wrong — sending it again cannot fix it), 401/403 (the credential
 * was refused — repeating the same credential only hammers the receiver), and
 * any other 4xx (the destination is wrong).
 */
export function classifyHttpFailure(status: number): FailureClassification {
  if (status === 408) return { reason: "request_timeout", disposition: "retry" };
  if (status === 429) return { reason: "rate_limited", disposition: "retry" };
  if (status >= 500) return { reason: "http_5xx", disposition: "retry" };
  if (status === 401 || status === 403) return { reason: "authentication_failed", disposition: "permanent" };
  if (status === 422) return { reason: "refused_by_receiver", disposition: "permanent" };
  if (status === 400 || status === 413) return { reason: "invalid_payload", disposition: "permanent" };
  if (status === 404 || status === 405 || status === 410) return { reason: "not_found", disposition: "permanent" };
  return { reason: "client_error", disposition: "permanent" };
}

/** Classifies a failure that never produced an HTTP status. */
export function classifyTransportFailure(error: unknown): FailureClassification {
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "AbortError" || name === "TimeoutError" || /aborted|timeout/i.test(message)) {
    return { reason: "timeout", disposition: "retry" };
  }
  return { reason: "connection_error", disposition: "retry" };
}

/**
 * Parses a Retry-After header. Accepts delta-seconds or an HTTP date. Returns
 * milliseconds from `nowMs`, or null when the header is absent or untrustworthy.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs: number): number | null {
  if (headerValue === null || headerValue === undefined) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return seconds * 1000;
  }
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return null;
  const delta = when - nowMs;
  return delta > 0 ? delta : null;
}

export interface RetryDecisionInput {
  attempt: number;
  maxAttempts: number;
  disposition: RetryDisposition;
  /** Retry-After the receiver sent, in milliseconds. */
  retryAfterMs?: number | null;
}

export interface RetryDecision {
  retry: boolean;
  /** True when the attempt budget or a permanent failure ends the event's life. */
  deadLetter: boolean;
}

/**
 * Whether to attempt again.
 *
 * A permanent failure is never retried: the next attempt would send the same
 * message to a receiver that has already said no. A retryable failure is
 * retried until the attempt budget is spent, after which the event is
 * dead-lettered — kept in the database, pullable, and replayable, but no
 * longer hammering the receiver.
 */
export function decideRetry(input: RetryDecisionInput): RetryDecision {
  if (input.disposition === "permanent") return { retry: false, deadLetter: true };
  if (input.attempt >= input.maxAttempts) return { retry: false, deadLetter: true };
  return { retry: true, deadLetter: false };
}
