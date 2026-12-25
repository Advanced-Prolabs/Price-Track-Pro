import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifySignature } from "../../src/security/hmac.js";

/**
 * A stand-in for the Price Track supplier receiver.
 *
 * It speaks the same contract as `public.supplier_event`
 * (supabase/migrations/20261224001000_price_suppliers.sql) so the sender is
 * exercised against the real semantics without the Supabase stack:
 *
 *   POST /api/webhooks/prices/<supplierId>
 *     x-pricetrack-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
 *
 *   200 {result: "accepted"}                      recorded
 *   200 {result: "accepted", duplicate: true}     already processed; counted once
 *   200 {result: "checked"|"noted", reason}       understood, nothing recorded
 *   422 {result: "refused", reason}               understood and rejected (permanent)
 *   400 {error: "not_json"|"unknown_event_type"|"bad_event_id"|"bad_status"}
 *   401 {error: "signature_missing"|"signature_mismatch"|"clock_or_replay"}
 *
 * It keeps a ledger of processed event ids, so a duplicate delivery is answered
 * "duplicate" and the downstream effect runs exactly once. A scripted response
 * can be queued to simulate a receiver that is down, busy, refusing, or
 * answering a 2xx that is not an acknowledgement at all.
 */

export interface ReceivedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  at: number;
}

export interface ScriptedResponse {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

export interface PriceTrackReceiver {
  port: number;
  baseUrl: string;
  /** The supplier endpoint the sender is configured with. */
  supplierId: string;
  /** Every request the receiver saw, in order. */
  requests: ReceivedRequest[];
  /** Event ids this receiver acted on. Each id appears once: a duplicate never adds a second effect. */
  effects: Map<string, { eventType: string; firstSeenAt: number }>;
  /** How many times each event id was delivered again after it had been processed. */
  duplicates: Map<string, number>;
  /** Responses sent instead of the default behaviour, consumed in order. */
  script: ScriptedResponse[];
  /** Drain the scripted responses so the default behaviour resumes. */
  clearScript(): void;
  /** The last request that carried a body. */
  last(): ReceivedRequest | undefined;
  close(): Promise<void>;
}

export interface ReceiverOptions {
  supplierId?: string;
  secret?: string;
}

export async function startPriceTrackReceiver(options: ReceiverOptions = {}): Promise<PriceTrackReceiver> {
  const supplierId = options.supplierId ?? "11111111-1111-4111-8111-111111111111";
  const secret = options.secret ?? "test-supplier-secret-0123456789abcd";
  const requests: ReceivedRequest[] = [];
  const effects = new Map<string, { eventType: string; firstSeenAt: number }>();
  const duplicates = new Map<string, number>();
  const script: ScriptedResponse[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      const seen: ReceivedRequest = {
        method: req.method ?? "GET",
        path,
        headers: req.headers,
        body,
        at: Date.now(),
      };
      requests.push(seen);

      const send = (status: number, payload: string, headers: Record<string, string> = {}): void => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(payload);
      };

      // A scripted answer wins, so a test can simulate an outage or a refusal.
      const scripted = script.shift();
      if (scripted) {
        send(scripted.status, scripted.body, scripted.headers);
        return;
      }

      // The supplier endpoint verifies the signature before it looks at anything else.
      if (path.startsWith("/api/webhooks/prices/")) {
        const header = req.headers["x-pricetrack-signature"];
        const signature = Array.isArray(header) ? header[0] : header;
        const verified = verifySignature(body, signature, secret);
        if (!verified.valid) {
          const error =
            verified.reason === "timestamp_out_of_tolerance"
              ? "clock_or_replay"
              : verified.reason === "signature_mismatch"
                ? "signature_mismatch"
                : "signature_missing";
          send(401, JSON.stringify({ error }));
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          send(400, JSON.stringify({ error: "not_json" }));
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          send(400, JSON.stringify({ error: "not_json" }));
          return;
        }
        const event = parsed as Record<string, unknown>;
        const eventId = event.eventId;
        if (typeof eventId !== "string" || eventId.length === 0) {
          send(400, JSON.stringify({ error: "bad_event_id" }));
          return;
        }
        if (event.eventType === "connection.test") {
          send(200, JSON.stringify({ result: "connected", mode: "live" }));
          return;
        }
        // A change or an intervention is understood, acknowledged as a note and
        // kept in the ledger; it carries no price and changes nothing else.
        if (event.eventType === "price.monitor.changed" || event.eventType === "price.monitor.intervention") {
          const reason = event.eventType === "price.monitor.changed" ? "change_noted" : "intervention_noted";
          if (effects.has(eventId)) {
            duplicates.set(eventId, (duplicates.get(eventId) ?? 0) + 1);
            send(200, JSON.stringify({ result: "noted", reason, duplicate: true }));
            return;
          }
          effects.set(eventId, { eventType: event.eventType, firstSeenAt: Date.now() });
          send(200, JSON.stringify({ result: "noted", reason }));
          return;
        }
        if (event.eventType !== "price.monitor.result") {
          send(400, JSON.stringify({ error: "unknown_event_type" }));
          return;
        }
        const already = effects.get(eventId);
        if (already !== undefined) {
          // A repeated message is answered the same way and its effect runs once.
          duplicates.set(eventId, (duplicates.get(eventId) ?? 0) + 1);
          send(200, JSON.stringify({ result: "accepted", duplicate: true }));
          return;
        }
        effects.set(eventId, { eventType: String(event.eventType), firstSeenAt: Date.now() });
        send(200, JSON.stringify({ result: "accepted" }));
        return;
      }

      // A plain webhook: any 2xx is an acknowledgement.
      send(200, JSON.stringify({ received: true }));
    });
  });

  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    supplierId,
    requests,
    effects,
    duplicates,
    script,
    clearScript() {
      script.length = 0;
    },
    last() {
      for (let i = requests.length - 1; i >= 0; i -= 1) {
        const candidate = requests[i];
        if (candidate && candidate.body.length > 0) return candidate;
      }
      return undefined;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The supplier secret the receiver and the sender share in these tests. */
export const TEST_SUPPLIER_SECRET = "test-supplier-secret-0123456789abcd";
