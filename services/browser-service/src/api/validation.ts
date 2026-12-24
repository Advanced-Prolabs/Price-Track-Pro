import { z } from "zod";
import { isKnownCurrency } from "../extraction/money.js";
import { ServiceError } from "../domain/types.js";
import { domainOf } from "../security/url-policy.js";

/**
 * Request bodies and query strings.
 *
 * Validation happens before any database or browser work, and the error shape
 * is the same `{ error: { code, message, details } }` envelope the rest of the
 * API uses — a caller never has to parse a different format for a 400.
 */

const MAX_URL_LENGTH = 2048;

const urlString = z
  .string()
  .trim()
  .min(1, "url is required")
  .max(MAX_URL_LENGTH, "url is too long")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "url must be an absolute http(s) URL");

const currencyString = z
  .string()
  .trim()
  .toUpperCase()
  .refine((value) => isKnownCurrency(value), "currency must be a supported ISO 4217 code");

const selectorString = z
  .string()
  .trim()
  .min(1, "selector must not be empty")
  .max(400, "selector is too long");

const selectorList = z.array(selectorString).max(40, "at most 40 selectors are allowed");

export const extractionSchema = z
  .object({
    method: z.enum(["auto", "selectors", "structured"]).optional(),
    priceSelectors: selectorList.optional(),
    availabilitySelectors: selectorList.optional(),
    excludeSelectors: selectorList.optional(),
  })
  .strict();

/** A session id as issued by POST /api/v1/sessions. */
const sessionIdString = z
  .string()
  .trim()
  .min(1, "sessionId must not be empty")
  .max(128, "sessionId is too long")
  .regex(/^ses_[a-z0-9]+$/, "sessionId is not a valid session identifier");

export const createMonitorSchema = z
  .object({
    productId: z.string().trim().min(1, "productId is required").max(128),
    productName: z.string().trim().max(300).optional(),
    url: urlString,
    frequencySeconds: z.number().int("frequencySeconds must be an integer").positive(),
    currency: currencyString.optional(),
    enabled: z.boolean().optional(),
    callbackUrl: urlString,
    extraction: extractionSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    /** Bind the monitor to a retailer session this owner established. */
    sessionId: sessionIdString.optional(),
  })
  .strict();

export const patchMonitorSchema = z
  .object({
    productName: z.string().trim().max(300).nullable().optional(),
    url: urlString.optional(),
    frequencySeconds: z.number().int("frequencySeconds must be an integer").positive().optional(),
    currency: currencyString.optional(),
    enabled: z.boolean().optional(),
    callbackUrl: urlString.optional(),
    extraction: extractionSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    /** A session id to bind, or null to unbind. */
    sessionId: sessionIdString.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "at least one field must be provided");

export const listMonitorsQuerySchema = z.object({
  status: z.enum(["active", "paused", "deleted"]).optional(),
  productId: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const listEventsQuerySchema = z.object({
  after: z.string().trim().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  monitorId: z.string().trim().min(1).max(128).optional(),
  deliveryStatus: z.enum(["pending", "delivered", "dead_letter"]).optional(),
});

export const listHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const replayEventSchema = z
  .object({
    callbackUrl: urlString.optional(),
  })
  .strict();

/** Session creation. `url` is the retailer page the user explicitly wants visited. */
export const createSessionSchema = z
  .object({
    url: urlString,
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const listSessionsQuerySchema = z.object({
  domain: z.string().trim().min(1).max(300).optional(),
  health: z.enum(["new", "healthy", "expired", "needs_interaction", "failed", "retired"]).optional(),
  includeRetired: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value) => value === true || value === "true" || value === "1"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const sessionActionSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict()
  .optional();

export type CreateMonitorBody = z.infer<typeof createMonitorSchema>;
export type PatchMonitorBody = z.infer<typeof patchMonitorSchema>;

/** Converts a Zod failure into the service's standard 400 error. */
export function validationError(error: z.ZodError): ServiceError {
  const issues = error.issues.map((issue) => ({
    path: issue.path.join(".") || "(body)",
    message: issue.message,
  }));
  const first = issues[0];
  return new ServiceError(
    "VALIDATION_ERROR",
    first ? `${first.path}: ${first.message}` : "Request validation failed",
    400,
    { issues },
  );
}

/** Parses with a Zod schema, translating failures into a ServiceError. */
export function parseOrThrow<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw validationError(result.error);
  return result.data;
}

/**
 * Coerces a validated URL plus optional frequency into the domain fields used by
 * the repository. Frequency bounds are enforced here because they come from
 * configuration, not from a static schema.
 */
export function describeTarget(url: string, frequencySeconds: number, limits: { min: number; max: number }): {
  url: string;
  domain: string;
  frequencySeconds: number;
} {
  if (frequencySeconds < limits.min) {
    throw new ServiceError(
      "VALIDATION_ERROR",
      `frequencySeconds must be at least ${limits.min} seconds`,
      400,
      { minFrequencySeconds: limits.min },
    );
  }
  if (frequencySeconds > limits.max) {
    throw new ServiceError(
      "VALIDATION_ERROR",
      `frequencySeconds must not exceed ${limits.max} seconds`,
      400,
      { maxFrequencySeconds: limits.max },
    );
  }
  const parsed = new URL(url);
  parsed.hash = "";
  return { url: parsed.toString(), domain: domainOf(parsed.toString()), frequencySeconds };
}
