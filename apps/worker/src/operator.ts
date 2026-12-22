import type pg from "pg";
import type { ExtractionResult, FailureReason } from "@ptp/engine";
import { knowledgeOf, refused, type SavedConfig } from "./intelligence";

interface View { url: string; title: string; shot: { data: string } | null; ended: string | null; note: string | null; result?: ExtractionResult; pick?: { text: string; cents: number | null } | null; snapshot?: string | null; [k: string]: unknown }
/** The visible browser, as the tracker reaches it. Each call throws an Error whose message is a short code. */
export interface OperatorBrowser {
  open(q: { id: string; url: string; variantKey: string | null; saved: SavedConfig | null; minutes: number; idleMinutes: number; minDelaySeconds: number }): Promise<View>;
  act(q: { id: string; kind: string; x?: number; y?: number; dy?: number }): Promise<View>;
  close(id: string): Promise<void>;
}
const CODES = ["session_busy", "session_over", "no_free_browser", "page_not_allowed", "page_did_not_open", "timeout", "browser_did_not_start"];

/**
 * Passes an administrator's steps to the visible browser and saves what it shows. The website never talks to the
 * browser, so no new door is opened to it. Returns true while there is something to follow.
 */
export async function relayOperator(db: pg.Pool | pg.PoolClient, browser: OperatorBrowser): Promise<boolean> {
  const s = (await db.query(`select s.*, ap.min_delay_seconds, private.may_visit(s.retailer_id) as may_visit, (private.setting('operator_session_minutes', '15'))::text::int as minutes, (private.setting('operator_idle_minutes', '4'))::text::int as idle from browser_sessions s join retailer_access_policies ap on ap.retailer_id = s.retailer_id where s.status in ('requested', 'open') limit 1`)).rows[0];
  if (!s) return false;
  const over = (reason: string, status: "closed" | "failed" = "closed") => db.query(`update browser_sessions set status = $2, end_reason = $3, ended_at = now() where id = $1 and status in ('requested', 'opening', 'open')`, [s.id, status, reason]);
  const save = async (v: View) => {
    const { shot, snapshot, result, pick, ended, ...view } = v;
    const brief = result && { status: result.status, reason: result.reason, cents: result.amountCents, currency: result.currency, original_cents: result.originalCents, stock: result.stock, confidence: result.confidence.score, name: result.product.name, variants: result.variants.slice(0, 20), candidates: result.candidates.slice(0, 25), notes: result.notes.slice(0, 6) };
    await db.query(`update browser_sessions set status = case when $6::text is null then 'open' else 'closed' end, opened_at = coalesce(opened_at, now()), updated_at = now(), view = $2, shot = coalesce(decode($3, 'base64'), shot), snapshot = coalesce(decode($4, 'base64'), snapshot), result = coalesce($5, result), pick = case when $7 then $8::jsonb else pick end, end_reason = $6, ended_at = case when $6::text is not null then now() end where id = $1 and status in ('opening', 'open')`,
      [s.id, JSON.stringify(view), shot?.data ?? null, snapshot ?? null, brief ? JSON.stringify(brief) : null, ended, pick !== undefined, pick ? JSON.stringify(pick) : null]);
    if (ended?.startsWith("store_refused:")) await refused(db, s.retailer_id, ended.slice(14) as FailureReason, null, s.url);
  };
  const code = (e: unknown) => { const m = (e as Error).message; return CODES.includes(m) ? m : "reader_unavailable"; };

  if (s.status === "requested") {
    if (!s.may_visit) { await over("store_closed", "failed"); return true; }
    // The store's own spacing counts here too, so an operator may wait a few seconds after an automatic check.
    if (!(await db.query(`update retailer_access_policies set last_request_at = now() where retailer_id = $1 and (last_request_at is null or last_request_at < now() - make_interval(secs => min_delay_seconds))`, [s.retailer_id])).rowCount) return true;
    if (!(await db.query(`update browser_sessions set status = 'opening' where id = $1 and status = 'requested'`, [s.id])).rowCount) return true;
    try { await save(await browser.open({ id: s.id, url: s.url, variantKey: s.variant_key || null, saved: (await knowledgeOf(db, s.retailer_id)).saved, minutes: s.minutes, idleMinutes: s.idle, minDelaySeconds: s.min_delay_seconds })); }
    catch (e) { await over(code(e), "failed"); }
    return true;
  }
  const a = (await db.query(`select * from browser_session_actions where session_id = $1 and status = 'queued' order by (kind = 'close') desc, id limit 1`, [s.id])).rows[0];
  if (!a) return true;
  const mark = (status: "done" | "failed") => db.query(`update browser_session_actions set status = $2, done_at = now() where id = $1`, [a.id, status]);
  if (a.kind === "close") { await browser.close(s.id).catch(() => {}); await mark("done"); await over("closed"); return true; }
  try {
    if (["click", "back", "reload"].includes(a.kind)) await db.query(`update retailer_access_policies set last_request_at = now() where retailer_id = $1`, [s.retailer_id]);
    await save(await browser.act({ id: s.id, kind: a.kind, ...a.params })); await mark("done");
  } catch (e) { await mark("failed"); const c = code(e); if (c !== "timeout") { if (c === "reader_unavailable") await browser.close(s.id).catch(() => {}); await over(c === "session_over" ? "time_limit" : c); } }
  return true;
}
