import type { ExecutionOutcome, MonitorRecord } from "../domain/types.js";

/**
 * The event contract sent to Price Track.
 *
 * Every execution produces exactly one event. A successful extraction carries a
 * price; a failed one carries an error code and no price — never a zero, never a
 * guess. The payload shape is deliberately flat and stable so the receiving
 * application can store it without understanding the browser service.
 */

export const PRICE_RESULT_EVENT_TYPE = "price.monitor.result";

export interface PriceResultEvent {
  eventId: string;
  eventType: string;
  executionId: string;
  monitorId: string;
  productId: string;
  status: "success" | "failed" | "ambiguous";
  price?: number;
  currency?: string;
  availability?: string | null;
  confidence?: number;
  extractionMethod?: string;
  priceType?: "current" | "promotional";
  rrp?: number | null;
  sourceUrl?: string;
  observedAt: string;
  errorCode?: string;
  error?: string;
  trigger?: string;
  attempt?: number;
  monitorStatus?: string;
  productName?: string | null;
}

export interface BuildEventInput {
  eventId: string;
  executionId: string;
  monitor: MonitorRecord;
  status: "success" | "failed" | "ambiguous";
  outcome?: ExecutionOutcome;
  observedAt: Date;
  trigger: string;
  attempt: number;
}

export function buildPriceResultEvent(input: BuildEventInput): PriceResultEvent {
  const { eventId, executionId, monitor, status, outcome, observedAt, trigger, attempt } = input;

  const base: PriceResultEvent = {
    eventId,
    eventType: PRICE_RESULT_EVENT_TYPE,
    executionId,
    monitorId: monitor.id,
    productId: monitor.productId,
    status,
    observedAt: observedAt.toISOString(),
    trigger,
    attempt,
    monitorStatus: monitor.status,
    productName: monitor.productName,
  };

  if (status === "success" && outcome && outcome.status === "success") {
    return {
      ...base,
      price: outcome.price,
      currency: outcome.currency,
      availability: outcome.availability ?? null,
      confidence: outcome.confidence,
      extractionMethod: outcome.extractionMethod,
      priceType: outcome.priceType ?? "current",
      rrp: outcome.rrp ?? null,
      sourceUrl: outcome.sourceUrl,
    };
  }

  if (status === "ambiguous" && outcome) {
    return {
      ...base,
      currency: outcome.currency,
      sourceUrl: outcome.sourceUrl,
      confidence: outcome.confidence,
      extractionMethod: outcome.extractionMethod,
      errorCode: outcome.errorCode ?? "PRICE_AMBIGUOUS",
      error: outcome.errorMessage ?? "Several candidate prices were found and none could be confirmed",
    };
  }

  return {
    ...base,
    errorCode: outcome?.errorCode ?? "INTERNAL_ERROR",
    error: outcome?.errorMessage ?? "The execution failed",
    sourceUrl: outcome?.sourceUrl,
  };
}
