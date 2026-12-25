/** Shared domain types and the canonical error-code vocabulary. */

export type MonitorStatus = "active" | "paused" | "deleted";
export type ExecutionStatus = "queued" | "running" | "success" | "ambiguous" | "failed" | "cancelled";
export type ExecutionTrigger = "scheduled" | "manual" | "retry";
export type DeliveryStatus = "pending" | "delivered" | "dead_letter";

/**
 * Failure taxonomy. `transient` failures are retried with backoff; `permanent`
 * ones are not retried on the same schedule (the next scheduled run still
 * happens, because a retailer restriction may lift).
 */
export const ERROR_CODES = {
  // Permanent: the request itself is invalid.
  INVALID_URL: { transient: false, description: "The product URL is not valid or not permitted" },
  BLOCKED_DESTINATION: { transient: false, description: "The destination resolves to a blocked address" },
  BLOCKED_REDIRECT: { transient: false, description: "A redirect pointed at a blocked destination" },
  DOMAIN_NOT_ALLOWED: { transient: false, description: "The domain is not on the configured allowlist" },
  INVALID_CONFIGURATION: { transient: false, description: "The monitor configuration is invalid" },

  // Access restriction: the page could not be read.
  ACCESS_RESTRICTED: { transient: false, description: "The retailer refused access (403)" },
  AUTHENTICATION_REQUIRED: { transient: false, description: "The retailer requires a signed-in session" },
  SESSION_EXPIRED: { transient: false, description: "The retailer browser session expired and must be renewed" },
  SESSION_PROFILE_MISSING: { transient: false, description: "The stored browser profile for the session is missing" },
  NOT_FOUND: { transient: false, description: "The page does not exist (404/410)" },
  CAPTCHA_REQUIRED: { transient: true, description: "A CAPTCHA or bot check blocked the page" },
  RATE_LIMITED: { transient: true, description: "The retailer rate limited the request (429)" },
  HTTP_ERROR: { transient: true, description: "The server returned an error status" },

  // Network.
  NAVIGATION_TIMEOUT: { transient: true, description: "The page did not finish loading in time" },
  NETWORK_ERROR: { transient: true, description: "A network error prevented navigation" },
  DNS_FAILURE: { transient: true, description: "The host name could not be resolved" },

  // Extraction.
  PRICE_NOT_FOUND: { transient: true, description: "The page loaded but no price could be extracted" },
  PRICE_AMBIGUOUS: { transient: true, description: "Several candidate prices were found and none was selected" },
  PRICE_INVALID: { transient: true, description: "The extracted price failed validation" },
  PAGE_EMPTY: { transient: true, description: "The page returned no usable content" },
  UNSUPPORTED_PAGE: { transient: false, description: "The page is not a product page" },
  CURRENCY_MISMATCH: { transient: false, description: "The page currency does not match the monitor currency" },

  // Monitor lifecycle.
  MONITOR_PAUSED: { transient: false, description: "The monitor is paused and must not execute" },
  MONITOR_DELETED: { transient: false, description: "The monitor was deleted and must not execute" },

  // Infrastructure.
  BROWSER_UNAVAILABLE: { transient: true, description: "The browser could not be started" },
  INTERNAL_ERROR: { transient: true, description: "An unexpected error occurred" },
  EXECUTION_TIMEOUT: { transient: true, description: "The execution exceeded its time budget" },
  SHUTDOWN: { transient: true, description: "The service stopped during the execution" },

  // API surface.
  VALIDATION_ERROR: { transient: false, description: "The request failed validation" },
  UNAUTHORIZED: { transient: false, description: "A valid API key is required" },
  RATE_LIMIT_EXCEEDED: { transient: true, description: "Too many requests" },
  NOT_FOUND_RESOURCE: { transient: false, description: "The requested resource does not exist" },
  CONFLICT: { transient: false, description: "The requested change conflicts with the current state" },
} as const satisfies Record<string, { transient: boolean; description: string }>;

export type ErrorCode = keyof typeof ERROR_CODES;

export function isErrorCode(value: string): value is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, value);
}

export function isTransient(code: ErrorCode): boolean {
  return ERROR_CODES[code].transient;
}

/** Structured, user-facing failure. */
export class ServiceError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, httpStatus = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface ExtractionConfig {
  method: "auto" | "selectors" | "structured";
  priceSelectors: string[];
  availabilitySelectors: string[];
  excludeSelectors?: string[];
}

export interface MonitorRecord {
  id: string;
  productId: string;
  productName: string | null;
  url: string;
  domain: string;
  frequencySeconds: number;
  currency: string;
  status: MonitorStatus;
  enabled: boolean;
  callbackUrl: string;
  extraction: ExtractionConfig;
  metadata: Record<string, unknown>;
  nextRunAt: Date | null;
  lastRunAt: Date | null;
  lastStatus: string | null;
  lastErrorCode: string | null;
  consecutiveFailures: number;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  registeredAt: Date;
  updatedAt: Date;
  pausedAt: Date | null;
  deletedAt: Date | null;
  /** Authenticated key fingerprint that registered the monitor. */
  ownerId: string | null;
  /** Retailer session this monitor is bound to, when the user established one. */
  sessionId: string | null;
  /** True when a human must complete an interaction before monitoring resumes. */
  interventionRequired: boolean;
  interventionReason: string | null;
  interventionAt: Date | null;
}

export interface ExecutionRecord {
  id: string;
  monitorId: string;
  trigger: ExecutionTrigger;
  status: ExecutionStatus;
  attempt: number;
  scheduledFor: Date;
  availableAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  durationMs: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  price: string | null;
  currency: string | null;
  availability: string | null;
  confidence: string | null;
  extractionMethod: string | null;
  sourceUrl: string | null;
  strategy: string | null;
  observationId: string | null;
  diagnostics: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  /** Browser session this execution ran through, when one was bound. */
  sessionId: string | null;
}

/** A candidate price discovered on a page. */
export interface PriceCandidate {
  amount: number;
  currency: string | null;
  /** Where it came from, e.g. schema.org offer, JSON-LD, CSS selector. */
  method: string;
  /** The exact text the amount was parsed from, for diagnostics. */
  raw: string;
  /** 0..1 confidence that this is the current selling price. */
  confidence: number;
  priceType: "current" | "promotional" | "rrp";
  /** False when the candidate is a financing, delivery or accessory amount. */
  eligible: boolean;
  reason?: string;
}

export interface ExtractedResult {
  ok: true;
  price: number;
  currency: string;
  extractionMethod: string;
  confidence: number;
  priceType: "current" | "promotional";
  availability: string | null;
  productTitle: string | null;
  rrp: number | null;
  candidates: PriceCandidate[];
  sourceUrl: string;
}

export interface ExtractionFailure {
  ok: false;
  errorCode: ErrorCode;
  message: string;
  candidates: PriceCandidate[];
  /** Diagnostic detail for a failed extraction (sources tried, candidate list). */
  diagnostics?: Record<string, unknown>;
}

export type ExtractionOutcome = ExtractedResult | ExtractionFailure;

export interface ExecutionOutcome {
  status: "success" | "ambiguous" | "failed";
  price?: number;
  currency?: string;
  availability?: string | null;
  confidence?: number;
  extractionMethod?: string;
  priceType?: "current" | "promotional";
  sourceUrl?: string;
  productTitle?: string | null;
  rrp?: number | null;
  httpStatus?: number | null;
  errorCode?: ErrorCode;
  errorMessage?: string;
  strategy?: string;
  /** Retry-After the retailer sent, in milliseconds. Normalised before use. */
  retryAfterMs?: number | null;
  diagnostics: Record<string, unknown>;
  candidates?: PriceCandidate[];
}

export interface OutboundEventRecord {
  id: string;
  sequence: string;
  eventType: string;
  executionId: string;
  monitorId: string;
  productId: string | null;
  payload: Record<string, unknown>;
  deliveryStatus: DeliveryStatus;
  createdAt: Date;
  updatedAt: Date;
  /** Authenticated key fingerprint that owns the monitor this event came from. */
  ownerId: string | null;
  /** Price observation this event reports, when the execution recorded one. */
  observationId: string | null;
  /** Payload schema version. */
  schemaVersion: number;
  /** Stable per-event key used for downstream deduplication. */
  idempotencyKey: string | null;
}
