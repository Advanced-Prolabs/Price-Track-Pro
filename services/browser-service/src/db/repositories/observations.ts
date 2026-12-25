import type { Queryable } from "../pool.js";
import type { PriceCandidate } from "../../domain/types.js";

export interface PriceObservationRow {
  id: string;
  monitor_id: string;
  execution_id: string;
  product_id: string;
  price: string;
  currency: string;
  price_type: string;
  rrp: string | null;
  availability: string | null;
  confidence: string;
  extraction_method: string;
  source_url: string;
  observed_at: Date;
  product_title: string | null;
  candidates: PriceCandidate[];
  raw: Record<string, unknown>;
  created_at: Date;
}

export interface PriceObservation {
  id: string;
  monitorId: string;
  executionId: string;
  productId: string;
  price: number;
  currency: string;
  priceType: string;
  rrp: number | null;
  availability: string | null;
  confidence: number;
  extractionMethod: string;
  sourceUrl: string;
  observedAt: Date;
  productTitle: string | null;
  candidates: PriceCandidate[];
  raw: Record<string, unknown>;
  createdAt: Date;
}

const COLUMNS = `id, monitor_id, execution_id, product_id, price, currency, price_type, rrp,
  availability, confidence, extraction_method, source_url, observed_at, product_title,
  candidates, raw, created_at`;

export function mapObservation(row: PriceObservationRow): PriceObservation {
  return {
    id: row.id,
    monitorId: row.monitor_id,
    executionId: row.execution_id,
    productId: row.product_id,
    price: Number(row.price),
    currency: row.currency,
    priceType: row.price_type,
    rrp: row.rrp === null ? null : Number(row.rrp),
    availability: row.availability,
    confidence: Number(row.confidence),
    extractionMethod: row.extraction_method,
    sourceUrl: row.source_url,
    observedAt: row.observed_at,
    productTitle: row.product_title,
    candidates: row.candidates ?? [],
    raw: row.raw ?? {},
    createdAt: row.created_at,
  };
}

export interface CreateObservationInput {
  monitorId: string;
  executionId: string;
  productId: string;
  price: number;
  currency: string;
  priceType: "current" | "promotional";
  rrp: number | null;
  availability: string | null;
  confidence: number;
  extractionMethod: string;
  sourceUrl: string;
  observedAt: Date;
  productTitle: string | null;
  candidates: PriceCandidate[];
  raw: Record<string, unknown>;
}

/**
 * Price history. Separate from monitor configuration by design.
 *
 * Idempotency: the unique constraint on execution_id means a given execution can
 * produce at most one observation. record() inserts with ON CONFLICT DO NOTHING
 * and returns the existing row, so replaying a delivery or re-running an
 * idempotent request can never duplicate a price point.
 */
export class ObservationRepository {
  constructor(private readonly db: Queryable) {}

  async record(input: CreateObservationInput): Promise<{ observation: PriceObservation; created: boolean }> {
    const inserted = await this.db.query<PriceObservationRow>(
      `insert into price_observations (
         monitor_id, execution_id, product_id, price, currency, price_type, rrp, availability,
         confidence, extraction_method, source_url, observed_at, product_title, candidates, raw
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       on conflict (execution_id) do nothing
       returning ${COLUMNS}`,
      [
        input.monitorId,
        input.executionId,
        input.productId,
        input.price,
        input.currency,
        input.priceType,
        input.rrp,
        input.availability,
        input.confidence,
        input.extractionMethod,
        input.sourceUrl,
        input.observedAt,
        input.productTitle,
        JSON.stringify(input.candidates),
        JSON.stringify(input.raw),
      ],
    );
    const row = inserted.rows[0];
    if (row) return { observation: mapObservation(row), created: true };

    const existing = await this.findByExecution(input.executionId);
    if (!existing) {
      throw new Error(`Observation for execution ${input.executionId} could not be recorded`);
    }
    return { observation: existing, created: false };
  }

  async findByExecution(executionId: string): Promise<PriceObservation | null> {
    const result = await this.db.query<PriceObservationRow>(
      `select ${COLUMNS} from price_observations where execution_id = $1`,
      [executionId],
    );
    const row = result.rows[0];
    return row ? mapObservation(row) : null;
  }

  async listForMonitor(
    monitorId: string,
    options: { limit?: number; offset?: number; since?: Date; until?: Date } = {},
  ): Promise<PriceObservation[]> {
    const params: unknown[] = [monitorId];
    const clauses: string[] = ["monitor_id = $1"];
    if (options.since) {
      params.push(options.since);
      clauses.push(`observed_at >= $${params.length}`);
    }
    if (options.until) {
      params.push(options.until);
      clauses.push(`observed_at <= $${params.length}`);
    }
    params.push(options.limit ?? 100);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const result = await this.db.query<PriceObservationRow>(
      `select ${COLUMNS} from price_observations where ${clauses.join(" and ")}
       order by observed_at desc limit $${limitIndex} offset $${params.length}`,
      params,
    );
    return result.rows.map(mapObservation);
  }

  async latestForMonitor(monitorId: string): Promise<PriceObservation | null> {
    const result = await this.db.query<PriceObservationRow>(
      `select ${COLUMNS} from price_observations where monitor_id = $1 order by observed_at desc limit 1`,
      [monitorId],
    );
    const row = result.rows[0];
    return row ? mapObservation(row) : null;
  }

  /**
   * The observation immediately before the given execution, or null when the
   * monitor has never recorded one.
   *
   * Change detection uses this, so the comparison is always between the
   * observation being recorded and the one that preceded it — never against a
   * price that was read before the monitor was created, and never against an
   * arbitrary older row.
   *
   * `execution_id <> $2` excludes the observation this execution has just
   * written, so the query is safe to call after recording.
   */
  async previousForMonitor(monitorId: string, excludeExecutionId: string): Promise<PriceObservation | null> {
    const result = await this.db.query<PriceObservationRow>(
      `select ${COLUMNS} from price_observations
        where monitor_id = $1 and execution_id <> $2
        order by observed_at desc, created_at desc
        limit 1`,
      [monitorId, excludeExecutionId],
    );
    const row = result.rows[0];
    return row ? mapObservation(row) : null;
  }

  async countForMonitor(monitorId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `select count(*)::text as count from price_observations where monitor_id = $1`,
      [monitorId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}
