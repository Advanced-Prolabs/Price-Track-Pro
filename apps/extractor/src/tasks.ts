import http from "node:http";
import {
  parseTask, taskOutcome, verifyTaskSignature,
  TASK_ANSWER_KEEP_MS, TASK_MAX_BYTES, TASK_PATH, TASK_TOLERANCE_SECONDS,
  type AnalystTask, type TaskResult,
} from "@ptp/engine";
import type { ExtractRequest, ExtractResponse } from "./service";

export { TASK_PATH, TASK_TOLERANCE_SECONDS, TASK_HEADER, taskSignatureHeader, verifyTaskSignature, parseTask, taskOutcome } from "@ptp/engine";
export type { AnalystTask, TaskOutcome, TaskResult } from "@ptp/engine";

export interface TaskServerOptions {
  secret: string; toleranceSeconds?: number; maxBytes?: number; maxActive?: number; timeoutMs?: number;
  /** Seconds since the epoch. Tests set the clock here. */
  now?: () => number;
}
export type TaskService = { extract: (r: ExtractRequest) => Promise<ExtractResponse> };

/**
 * The tracker's price requests arrive here, signed with a shared secret that only the tracker and this service hold.
 * A task is a constrained reading: an address, a variant, and the store knowledge the tracker owns. It can never name
 * a callback address or where a result goes: this service answers the caller and forgets it.
 *
 * A task id is answered once: a repeated send of the same id gets the answer already worked out, instead of a second
 * visit to the store. A task that takes too long is answered with a timeout and forgotten.
 */
export function createTaskServer(service: TaskService, o: TaskServerOptions): http.Server {
  const secret = o.secret ?? "";
  if (secret.length < 24) throw new Error("the task secret must be at least 24 characters");
  const tolerance = o.toleranceSeconds ?? TASK_TOLERANCE_SECONDS, maxBytes = o.maxBytes ?? TASK_MAX_BYTES;
  const maxActive = o.maxActive ?? 4, timeoutMs = o.timeoutMs ?? 90_000;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  let active = 0;
  const answers = new Map<string, { at: number; body: string }>();
  const working = new Map<string, Promise<string>>();
  const send = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const remember = (id: string, body: string) => {
    answers.set(id, { at: Date.now(), body });
    if (answers.size > 500) for (const [k, v] of answers) { if (answers.size <= 250) break; if (Date.now() - v.at > TASK_ANSWER_KEEP_MS) answers.delete(k); }
  };
  const runTask = async (task: AnalystTask): Promise<string> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        service.extract({ url: task.url, variantKey: task.variantKey, allowBrowser: task.allowBrowser, saved: task.saved, order: task.order ?? undefined, publicData: task.publicData, currentCents: task.currentCents, patient: task.patient, mode: "check" }),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(Object.assign(new Error("task_timeout"), { timeout: true })), timeoutMs); }),
      ]);
      return JSON.stringify(taskOutcome(task, r, new Date()));
    } catch (e) {
      const timeout = (e as { timeout?: boolean }).timeout === true;
      return JSON.stringify({ taskId: task.taskId, requestId: task.requestId, error: timeout ? "timeout" : "internal" });
    } finally { if (timer) clearTimeout(timer); }
  };

  return http.createServer(async (req, res) => {
    if (req.method !== "POST" || (req.url ?? "") !== TASK_PATH) return send(res, 404, { error: "not_found" });
    if (active >= maxActive) return send(res, 503, { error: "busy" });
    active++;
    try {
      const parts: Buffer[] = []; let size = 0;
      for await (const c of req) { if ((size += (c as Buffer).length) > maxBytes) return send(res, 413, { error: "too_large" }); parts.push(c as Buffer); }
      const body = Buffer.concat(parts).toString("utf8");
      const verdict = verifyTaskSignature(secret, req.headers["x-extractor-signature"] as string | undefined, body, now(), tolerance);
      if (!verdict.ok) return send(res, 401, { error: "unauthorised", reason: verdict.reason });
      let parsed: unknown; try { parsed = JSON.parse(body); } catch { return send(res, 400, { error: "bad_json" }); }
      const task = parseTask(parsed); if (!task) return send(res, 400, { error: "bad_request" });
      const kept = answers.get(task.taskId); if (kept && Date.now() - kept.at < TASK_ANSWER_KEEP_MS) return send(res, 200, kept.body);
      const running = working.get(task.taskId);
      if (running) return send(res, 200, await running);
      const job = runTask(task);
      working.set(task.taskId, job);
      const answer = await job;
      working.delete(task.taskId);
      remember(task.taskId, answer);
      return send(res, 200, answer);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", msg: "task failed", error: String(e) }));
      if (!res.headersSent) send(res, 500, { error: "internal" });
    } finally { active--; }
  });
}
