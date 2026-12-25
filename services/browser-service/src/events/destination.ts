import type { AppConfig } from "../config.js";
import {
  DELIVERY_ATTEMPT_HEADER,
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  buildSignatureHeader,
} from "../security/hmac.js";
import type { DestinationKind } from "./delivery-policy.js";

/**
 * Where an event is delivered, and how it is signed.
 *
 * Two destinations exist:
 *
 *   price_track  The main Price Track application. The URL, the supplier id and
 *                the supplier key all come from server configuration:
 *                  POST <apiUrl>/api/webhooks/prices/<supplierId>
 *                The key is the credential Price Track issued for this service.
 *                When this destination is configured, a monitor's callbackUrl is
 *                NOT used: the delivery destination is operator-controlled, so
 *                an API caller cannot redirect events to an address of their
 *                choosing.
 *
 *   generic      A plain webhook for self-hosted or development use, signed with
 *                the service's own signing secret, sent to the monitor's
 *                callbackUrl. Used only when no Price Track receiver is
 *                configured.
 */

export interface DeliveryDestination {
  kind: DestinationKind;
  url: string;
  /** Credential used to sign the request. Never logged. */
  secret: string;
}

/**
 * Event types the Price Track supplier receiver understands.
 *
 * `price.monitor.result` carries an observation and is validated and recorded.
 * `price.monitor.changed` and `price.monitor.intervention` carry no price: the
 * receiver acknowledges them as `noted` and records them against the supplier's
 * event ledger so a change or an intervention is never silently lost
 * (supabase/migrations/20261225001000_supplier_event_types.sql).
 *
 * Anything else this service might emit in future answers 400
 * `unknown_event_type`, which is a permanent refusal, so an unknown type gets
 * no delivery attempt rather than a guaranteed rejection.
 */
const PRICE_TRACK_SUPPORTED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "price.monitor.result",
  "price.monitor.changed",
  "price.monitor.intervention",
]);

/** Whether a destination can accept this event type at all. */
export function supportsEventType(kind: DestinationKind, eventType: string): boolean {
  if (kind === "price_track") return PRICE_TRACK_SUPPORTED_EVENT_TYPES.has(eventType);
  return true;
}

/** Every event type this service emits. */
export function allEventTypes(): string[] {
  return ["price.monitor.result", "price.monitor.changed", "price.monitor.intervention"];
}

export interface DeliveryPlan {
  kind: DestinationKind;
  /** What is stored on the delivery row. For price_track this is a placeholder. */
  callbackUrl: string;
}

/**
 * Decides whether an event gets a delivery attempt, and to which contract.
 *
 * When the Price Track receiver is configured it is the only destination: a
 * monitor's callbackUrl is not used, so an API caller cannot redirect events to
 * an address of their choosing. An event type that receiver cannot accept gets
 * no delivery attempt — it stays in the outbox and on the pull API rather than
 * being sent to a receiver that would refuse it.
 *
 * When Price Track is not configured, every event type is delivered to the
 * monitor's callbackUrl over the generic contract.
 */
export function planDelivery(
  config: AppConfig,
  eventType: string,
  callbackUrl: string,
): DeliveryPlan | null {
  if (config.priceTrack.enabled) {
    if (!supportsEventType("price_track", eventType)) return null;
    // The real URL is resolved from configuration at send time; the stored
    // value is a marker so the row shows which contract it targets.
    return { kind: "price_track", callbackUrl: "price_track://configured" };
  }
  return { kind: "generic", callbackUrl };
}

/** The event types the configured destination can accept, for recovery sweeps. */
export function deliverableEventTypes(config: AppConfig): string[] {
  if (config.priceTrack.enabled) return allEventTypes().filter((type) => supportsEventType("price_track", type));
  return allEventTypes();
}

/**
 * The destination the operator configured, as opposed to one a caller supplied.
 *
 * Recovery sweeps need this. A recovered attempt must be sent where the
 * operator configured events to go — never where a caller asked — and the
 * repository has no configuration, so it cannot work this out itself. When no
 * receiver is configured there is no operator destination and this returns
 * null, which tells the sweep to fall back to the contract recorded on the
 * event's most recent attempt.
 */
export function configuredDestination(config: AppConfig): { kind: DestinationKind; callbackUrl: string } | null {
  if (!config.priceTrack.enabled) return null;
  // The URL is resolved from configuration at send time; this is the stored marker.
  return { kind: "price_track", callbackUrl: "price_track://configured" };
}

export interface DestinationInput {
  /** Kind recorded when the attempt was enqueued. */
  kind: DestinationKind;
  /** The monitor's callbackUrl, used only for a generic destination. */
  callbackUrl: string;
}

/** The Price Track supplier endpoint, or null when it is not configured. */
export function priceTrackEndpoint(config: AppConfig): string | null {
  if (!config.priceTrack.enabled) return null;
  const base = config.priceTrack.apiUrl.replace(/\/+$/, "");
  return `${base}/api/webhooks/prices/${encodeURIComponent(config.priceTrack.supplierId)}`;
}

/**
 * Resolves the destination for an attempt.
 *
 * When Price Track is configured the configured receiver always wins — including
 * over a callbackUrl that was registered earlier or that a caller supplied. The
 * `kind` recorded on the attempt decides whether the generic contract applies,
 * so an attempt that was enqueued for a generic endpoint is not silently
 * re-pointed at Price Track mid-retry.
 */
export function resolveDestination(config: AppConfig, input: DestinationInput): DeliveryDestination {
  if (input.kind === "price_track") {
    const endpoint = priceTrackEndpoint(config);
    if (!endpoint) {
      throw new Error("price_track destination requested but the Price Track receiver is not configured");
    }
    return { kind: "price_track", url: endpoint, secret: config.priceTrack.supplierSecret };
  }
  return { kind: "generic", url: input.callbackUrl, secret: config.webhook.signingSecret };
}

/** A log-safe description of a destination: never the secret, never the query. */
export function describeDestination(destination: DeliveryDestination): { kind: DestinationKind; host: string; path: string } {
  try {
    const parsed = new URL(destination.url);
    return { kind: destination.kind, host: parsed.host, path: parsed.pathname };
  } catch {
    return { kind: destination.kind, host: "invalid", path: "" };
  }
}

export interface DeliveryRequestInput {
  destination: DeliveryDestination;
  event: { id: string; eventType: string; payload: Record<string, unknown> };
  attempt: number;
  timestampSeconds: number;
  /** Exact request body. It is what the signature covers, so it must be sent verbatim. */
  body: string;
  userAgent?: string;
}

export interface DeliveryRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Builds the signed HTTP request.
 *
 * The signature is HMAC-SHA256 over "<timestamp>.<body>" — the same format the
 * Price Track receiver verifies (supabase/migrations/20261224001000_price_suppliers.sql,
 * private.supplier_refusal) and the same format buildSignatureHeader() produces.
 */
export function buildDeliveryRequest(input: DeliveryRequestInput): DeliveryRequest {
  const { destination, event, attempt, timestampSeconds, body } = input;
  const idempotencyKey =
    typeof event.payload.idempotencyKey === "string" ? event.payload.idempotencyKey : `${event.eventType}:${event.id}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": input.userAgent ?? "PriceTrack-BrowserService/1.0",
    [SIGNATURE_HEADER]: buildSignatureHeader(destination.secret, timestampSeconds, body),
    [EVENT_ID_HEADER]: event.id,
    [EVENT_TYPE_HEADER]: event.eventType,
    [DELIVERY_ATTEMPT_HEADER]: String(attempt),
    [TIMESTAMP_HEADER]: String(timestampSeconds),
    [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
  };
  if (destination.kind === "price_track") {
    headers["accept"] = "application/json";
  }
  return { url: destination.url, headers, body };
}

/**
 * The header the sender adds for a receiver-side duplicate check. The Price
 * Track receiver deduplicates on the event id inside the body; this header is
 * available to any other receiver that keeps its own ledger.
 */
export { IDEMPOTENCY_KEY_HEADER };
