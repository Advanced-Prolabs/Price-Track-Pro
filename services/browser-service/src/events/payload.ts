import type { ExecutionOutcome, MonitorRecord } from "../domain/types.js";

/**
 * The event contract sent to Price Track.
 *
 * Event types
 * -----------
 *   price.monitor.result    One look at the product page. Carries the price when
 *                           it was read, or an error code and no price — never a
 *                           zero, never a guess. This is the message the Price
 *                           Track supplier receiver accepts and records, and it
 *                           is sent once per execution because the receiver
 *                           treats a message as a fresh confirmation of the
 *                           price ("one message is one look at the store").
 *   price.monitor.changed   Emitted only when the observation differs from the
 *                           previous one for the same monitor: a price change, an
 *                           availability change, or both. An unchanged observation
 *                           never produces one, so a monitor polling a stable page
 *                           produces no change events at all.
 *   price.monitor.intervention
 *                           A human must act (CAPTCHA, login wall, refusal,
 *                           expired session) before the monitor can run again.
 *
 * Every payload carries a schema version and a stable idempotency key, and the
 * event id is the id of the persisted outbound event, so a retry of the same
 * event is recognisable downstream as the same message.
 *
 * The payload is deliberately flat and stable, and contains no credential, no
 * session material and no owner identifier.
 */

export const PRICE_RESULT_EVENT_TYPE = "price.monitor.result";
export const PRICE_CHANGED_EVENT_TYPE = "price.monitor.changed";
export const INTERVENTION_EVENT_TYPE = "price.monitor.intervention";

/** Bumped when a payload shape changes in a way a receiver must know about. */
export const EVENT_SCHEMA_VERSION = 1;

export type DeliveryEventType =
  | typeof PRICE_RESULT_EVENT_TYPE
  | typeof PRICE_CHANGED_EVENT_TYPE
  | typeof INTERVENTION_EVENT_TYPE;

/** The idempotency key sent to a receiver: stable for the life of the event. */
export function idempotencyKeyFor(eventType: string, executionId: string): string {
  return `${eventType}:${executionId}`;
}

export interface PriceResultEvent {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  idempotencyKey: string;
  executionId: string;
  monitorId: string;
  observationId?: string;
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
  /** The observation this execution recorded, when there was one. */
  observationId?: string | null;
}

export function buildPriceResultEvent(input: BuildEventInput): PriceResultEvent {
  const { eventId, executionId, monitor, status, outcome, observedAt, trigger, attempt } = input;

  const base: PriceResultEvent = {
    eventId,
    eventType: PRICE_RESULT_EVENT_TYPE,
    schemaVersion: EVENT_SCHEMA_VERSION,
    idempotencyKey: idempotencyKeyFor(PRICE_RESULT_EVENT_TYPE, executionId),
    executionId,
    monitorId: monitor.id,
    ...(input.observationId ? { observationId: input.observationId } : {}),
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

/** A comparable view of one observation, for change detection. */
export interface ObservationSnapshot {
  price: number;
  currency: string;
  availability: string | null;
}

export type ChangeKind = "price" | "availability" | "price_and_availability";

export interface PriceChangeEvent {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  idempotencyKey: string;
  executionId: string;
  monitorId: string;
  observationId?: string;
  productId: string;
  changeKind: ChangeKind;
  price?: { previous: number; current: number; currency: string; delta: number; deltaPercent: number | null };
  availability?: { previous: string | null; current: string | null };
  sourceUrl?: string;
  observedAt: string;
  productName?: string | null;
}

export interface BuildChangeInput {
  eventId: string;
  executionId: string;
  observationId?: string | null;
  monitor: MonitorRecord;
  previous: ObservationSnapshot;
  current: ObservationSnapshot;
  observedAt: Date;
  sourceUrl?: string;
}

/** Availability is compared case-insensitively and whitespace-normalised. */
export function normaliseAvailability(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().replace(/\s+/g, " ").toLowerCase();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * What changed between two observations, or null when nothing did.
 *
 * A missing availability on either side is not treated as a change: an
 * availability that could not be read is unknown, not "changed to nothing".
 */
export function detectChange(
  previous: ObservationSnapshot,
  current: ObservationSnapshot,
): { kind: ChangeKind; priceChanged: boolean; availabilityChanged: boolean } | null {
  const priceChanged =
    previous.price !== current.price ||
    previous.currency.toUpperCase() !== current.currency.toUpperCase();
  const before = normaliseAvailability(previous.availability);
  const after = normaliseAvailability(current.availability);
  const availabilityChanged = before !== null && after !== null && before !== after;

  if (priceChanged && availabilityChanged) {
    return { kind: "price_and_availability", priceChanged, availabilityChanged };
  }
  if (priceChanged) return { kind: "price", priceChanged, availabilityChanged };
  if (availabilityChanged) return { kind: "availability", priceChanged, availabilityChanged };
  return null;
}

export function buildPriceChangeEvent(input: BuildChangeInput): PriceChangeEvent {
  const { eventId, executionId, monitor, previous, current, observedAt } = input;
  const change = detectChange(previous, current);
  if (!change) {
    throw new Error("buildPriceChangeEvent called for an observation that did not change");
  }
  const delta = Number((current.price - previous.price).toFixed(2));
  const deltaPercent = previous.price > 0 ? Number(((delta / previous.price) * 100).toFixed(2)) : null;

  const payload: PriceChangeEvent = {
    eventId,
    eventType: PRICE_CHANGED_EVENT_TYPE,
    schemaVersion: EVENT_SCHEMA_VERSION,
    idempotencyKey: idempotencyKeyFor(PRICE_CHANGED_EVENT_TYPE, executionId),
    executionId,
    monitorId: monitor.id,
    ...(input.observationId ? { observationId: input.observationId } : {}),
    productId: monitor.productId,
    changeKind: change.kind,
    observedAt: observedAt.toISOString(),
    productName: monitor.productName,
  };
  if (change.priceChanged) {
    payload.price = {
      previous: previous.price,
      current: current.price,
      currency: current.currency,
      delta,
      deltaPercent,
    };
  }
  if (change.availabilityChanged) {
    payload.availability = {
      previous: normaliseAvailability(previous.availability),
      current: normaliseAvailability(current.availability),
    };
  }
  if (input.sourceUrl) payload.sourceUrl = input.sourceUrl;
  return payload;
}

export interface InterventionEvent {
  eventId: string;
  eventType: string;
  schemaVersion: number;
  idempotencyKey: string;
  executionId: string;
  monitorId: string;
  productId: string;
  errorCode: string;
  reason: string;
  monitorStatus: string;
  observedAt: string;
  productName?: string | null;
}

export interface BuildInterventionInput {
  eventId: string;
  executionId: string;
  monitor: MonitorRecord;
  errorCode: string;
  reason: string;
  observedAt: Date;
}

/** A monitor that cannot run again until a human acts in the browser. */
export function buildInterventionEvent(input: BuildInterventionInput): InterventionEvent {
  const { eventId, executionId, monitor, errorCode, reason, observedAt } = input;
  return {
    eventId,
    eventType: INTERVENTION_EVENT_TYPE,
    schemaVersion: EVENT_SCHEMA_VERSION,
    idempotencyKey: idempotencyKeyFor(INTERVENTION_EVENT_TYPE, executionId),
    executionId,
    monitorId: monitor.id,
    productId: monitor.productId,
    errorCode,
    reason,
    monitorStatus: monitor.status,
    observedAt: observedAt.toISOString(),
    productName: monitor.productName,
  };
}

/**
 * Which events one execution produces.
 *
 * This is the whole generation policy, in one pure function, so it can be
 * reasoned about and unit-tested without a database:
 *
 *   * price.monitor.result — always exactly one per execution. It is the feed
 *     confirmation Price Track records, and the receiver is built around getting
 *     one per look at the page ("one message is one look at the store"; a price
 *     nobody renews is shown as late). It is NOT a change notification.
 *   * price.monitor.changed — only when this observation differs from the
 *     previous one for the same monitor. An unchanged observation produces no
 *     change event at all, however many times the monitor polls. There is no
 *     previous observation on the first successful read, so nothing is emitted.
 *   * price.monitor.intervention — only when a human must act before the monitor
 *     can run again, and only on the execution that discovered it (the monitor is
 *     then held, so later executions do not repeat it).
 *
 * Every returned descriptor carries a stable idempotency key derived from the
 * event type and the execution, so a retry of the same execution can never
 * produce a second event of the same kind.
 */
export interface PlannedEvent {
  eventId: string;
  eventType: string;
  idempotencyKey: string;
  schemaVersion: number;
  observationId: string | null;
  payload: Record<string, unknown>;
}

export interface PlanExecutionEventsInput {
  executionId: string;
  monitor: MonitorRecord;
  status: "success" | "failed" | "ambiguous";
  outcome?: ExecutionOutcome;
  observedAt: Date;
  trigger: string;
  attempt: number;
  /** The observation this execution recorded, when there was one. */
  observationId?: string | null;
  /** The observation before this one, when the monitor has one. */
  previous?: ObservationSnapshot | null;
  /** This execution's observation, when it recorded one. */
  current?: ObservationSnapshot | null;
  /** Set when this execution put the monitor into intervention. */
  intervention?: { errorCode: string; reason: string } | null;
  sourceUrl?: string;
  /** Injectable id generator so tests can assert exact ids. */
  newId?: () => string;
}

export function planExecutionEvents(input: PlanExecutionEventsInput): PlannedEvent[] {
  const newId = input.newId ?? ((): string => {
    throw new Error("planExecutionEvents requires a newId generator");
  });
  const planned: PlannedEvent[] = [];
  const observationId = input.observationId ?? null;

  const resultId = newId();
  const result = buildPriceResultEvent({
    eventId: resultId,
    executionId: input.executionId,
    monitor: input.monitor,
    status: input.status,
    outcome: input.outcome,
    observedAt: input.observedAt,
    trigger: input.trigger,
    attempt: input.attempt,
    observationId,
  });
  planned.push({
    eventId: resultId,
    eventType: result.eventType,
    idempotencyKey: result.idempotencyKey,
    schemaVersion: result.schemaVersion,
    observationId,
    payload: result as unknown as Record<string, unknown>,
  });

  if (input.previous && input.current && detectChange(input.previous, input.current)) {
    const changeId = newId();
    const change = buildPriceChangeEvent({
      eventId: changeId,
      executionId: input.executionId,
      observationId,
      monitor: input.monitor,
      previous: input.previous,
      current: input.current,
      observedAt: input.observedAt,
      sourceUrl: input.sourceUrl,
    });
    planned.push({
      eventId: changeId,
      eventType: change.eventType,
      idempotencyKey: change.idempotencyKey,
      schemaVersion: change.schemaVersion,
      observationId,
      payload: change as unknown as Record<string, unknown>,
    });
  }

  if (input.intervention) {
    const interventionId = newId();
    const intervention = buildInterventionEvent({
      eventId: interventionId,
      executionId: input.executionId,
      monitor: input.monitor,
      errorCode: input.intervention.errorCode,
      reason: input.intervention.reason,
      observedAt: input.observedAt,
    });
    planned.push({
      eventId: interventionId,
      eventType: intervention.eventType,
      idempotencyKey: intervention.idempotencyKey,
      schemaVersion: intervention.schemaVersion,
      observationId: null,
      payload: intervention as unknown as Record<string, unknown>,
    });
  }

  return planned;
}
