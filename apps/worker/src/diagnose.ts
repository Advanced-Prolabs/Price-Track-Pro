import type pg from "pg";
import { parseConfig, type VisitReport } from "@ptp/engine";
import { countVisit, end, knowledgeOf, refused, type SavedConfig } from "./intelligence";
import { inTx, policyFor, type Extraction, type Job } from "./jobs";

export type Diagnoser = (q: { url: string; variantKey: string | null; saved: SavedConfig | null; visible: boolean | null }) => Promise<Extraction & { report: VisitReport; rules: { config: unknown; basis: string[] } | null }>;

/**
 * Looks closely at one page, once. It counts as a visit, and a refusal is treated like any other: the whole store waits.
 * The price that was seen is shown to the administrator and is not recorded as a price.
 */
export async function runDiagnosis(db: pg.Pool, job: Job, diagnose?: Diagnoser): Promise<void> {
  const d = (await db.query(`select * from browser_diagnoses where id = $1 and status = 'queued'`, [job.subject_id])).rows[0];
  if (!d) return void (await end(db, job, "cancelled"));
  const stop = (error: string, note: string) => inTx(db, async (tx) => { await tx.query(`update browser_diagnoses set status = 'failed', error = $2, finished_at = now() where id = $1`, [d.id, error]); await end(tx, job, "failed", { error: note }); });
  // The store may have been closed while this was waiting.
  const policy = await policyFor(db, "r.id = $1", d.retailer_id), open = (await db.query(`select private.may_visit($1) as ok`, [d.retailer_id])).rows[0].ok;
  if (!open || !policy?.allow_browser) return stop("store_closed", "retailer switched off");
  let x: Awaited<ReturnType<Diagnoser>>;
  try { if (!diagnose) throw new Error("not available"); x = await diagnose({ url: d.url, variantKey: d.variant_key || null, saved: (await knowledgeOf(db, d.retailer_id)).saved, visible: d.visible }); }
  catch (e) { return stop("reader_unavailable", (e as Error).message.slice(0, 200)); }
  const rules = x.rules ? parseConfig(x.rules.config) : null, good = rules && !rules.problems.length ? rules.config : null, r = x.result, shot = x.insight?.shot?.data;
  await inTx(db, async (tx) => {
    await countVisit(tx, d.retailer_id, x); if (r.status === "blocked") await refused(tx, d.retailer_id, r.reason, x.retryAfterSeconds, d.url);
    await tx.query(`update browser_diagnoses set status = 'done', report = $2, result = $3, rules = $4, basis = $5, shot = case when octet_length($6) < 1900000 then decode($6, 'base64') end, finished_at = now() where id = $1`,
      [d.id, JSON.stringify(x.report), JSON.stringify({ status: r.status, cents: r.amountCents, currency: r.currency, name: r.product.name, stock: r.stock, confidence: r.confidence.score, notes: r.notes.slice(0, 6) }), good && JSON.stringify(good), good ? x.rules!.basis : [], shot ?? null]);
    await end(tx, job, "succeeded", { ms: r.durationMs, result: r.status });
  });
}
