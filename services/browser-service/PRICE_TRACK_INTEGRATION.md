# Price Track integration — event delivery

How the Browser Polling Service tells the main Price Track application what it
observed, and what is and is not actually verified.

## Integration status — read this first

The four stages of an integration are **not** the same thing. Current state:

| Stage | Status | Evidence |
|---|---|---|
| 1. Browser-service sender implemented | **Yes** | `src/events/*`, `src/db/repositories/{events,deliveries}.ts` |
| 2. Receiver implemented | **Yes — already existed, unchanged by this work** | `apps/web/src/app/api/webhooks/prices/[id]/route.ts` → SQL function `public.supplier_event` in `supabase/migrations/20261224001000_price_suppliers.sql`, exercised by `apps/worker/test/suppliers.test.ts` |
| 3. Main application integration tested | **No** | No test in this repository drives the browser service against a running Supabase stack. The browser-service tests use a local HTTP receiver that implements the *same* contract. |
| 4. End-to-end integration completed | **No** | Not demonstrated. `test/integration/event-delivery.test.ts` (the 25-scenario suite) is **not yet written** — see "Remaining work". |

**Do not describe this integration as complete.** The sender is implemented and
the receiver exists, but the two have never been run against each other. Anything
below marked *implemented* means the code exists and type-checks; it does not mean
it has been proven end to end.

## Actual receiver contract (discovered, not invented)

The main application already exposes a supplier price-feed endpoint:

```
POST <app-url>/api/webhooks/prices/<supplierId>
x-pricetrack-signature: t=<unix-seconds>,v1=<hex hmac-sha256>
content-type: application/json
```

- Route: `apps/web/src/app/api/webhooks/prices/[id]/route.ts`.
  64 KB body cap (`413 {error:"too_large"}`), reads the raw body, forwards it to
  the RPC `supplier_event(p_supplier, p_signature, p_body)`. It holds no key of
  its own: the supplier signature is the only authentication.
- Receiver: `public.supplier_event` in
  `supabase/migrations/20261224001000_price_suppliers.sql`.
- Signature: HMAC-SHA256 over `"<t>.<body>"`, ±300 s clock tolerance, per-supplier
  secret, previous key accepted for one day after rotation. Byte-for-byte the same
  format as `buildSignatureHeader()` in `src/security/hmac.ts`.
- Accepts `eventType` values `price.monitor.result` and `connection.test`. Anything
  else answers `400 {error:"unknown_event_type"}`.
- Acknowledgement body: `200 {result: "accepted" | "checked" | "noted", reason?, duplicate?}`,
  `422 {result:"refused", reason}`, `400 {error}`, `401 {error}`, `429 {error:"rate_limited"}`.
- Duplicate protection (receiver-side, already present): `pg_advisory_xact_lock` on
  `(supplier, eventId)` plus primary key `(supplier_id, event_id)`. A repeat answers
  `200 {result:"accepted", duplicate:true}` and is counted once.
- Validation: price 0.01–1 000 000 with 2 decimals, `currency` must be `AUD`,
  `confidence >= 0.6`, `observedAt` within −6 h … +5 min, `sourceUrl` must be the
  product's own page (`private.same_page`).

## Event types implemented by the sender

Defined in `src/events/payload.ts`. Every payload carries `schemaVersion`
(currently `1`) and a stable `idempotencyKey` (`"<eventType>:<executionId>"`).

| Event type | When | Delivered to Price Track? | Receiver answer |
|---|---|---|---|
| `price.monitor.result` | Once per execution (feed confirmation) | **Yes** | `200 {result:"accepted"\|"checked"\|"noted"}` |
| `price.monitor.changed` | Only when the observation differs from the previous one for that monitor (price and/or availability) | **Yes** | `200 {result:"noted", reason:"change_noted"}` — kept in `supplier_events`, never writes a feed or a price |
| `price.monitor.intervention` | When an execution puts the monitor into human intervention | **Yes** | `200 {result:"noted", reason:"intervention_noted"}` — same |

The receiver accepts all three types as of
`supabase/migrations/20261225001000_supplier_event_types.sql`. A change or an
intervention carries no price: it is acknowledged as `noted` and recorded in
`public.supplier_events` against the product it is about, so nothing is silently
lost, and it never touches `source_items`, `data_sources` or `product_listings`.
An unknown event type still answers `400 unknown_event_type`, which is a permanent
refusal — so `supportsEventType()` refuses to create a delivery attempt for a type
the configured receiver would reject.

Change detection lives in `detectChange()`: price or currency differs, or
availability differs case-insensitively. An unchanged observation emits **no**
change event. A missing availability on either side is treated as unknown, not a
change. There is no previous observation on the first read, so nothing is emitted.

Generation policy is the single pure function `planExecutionEvents()`, so the
whole rule set is testable without a database.

## Sender implementation locations

| Concern | File |
|---|---|
| Event payloads, schema version, generation policy | `src/events/payload.ts` |
| Acknowledgement parsing, retry classification, Retry-After | `src/events/delivery-policy.ts` |
| Destination resolution, signed request construction, delivery planning | `src/events/destination.ts` |
| Delivery worker (claim → send → persist) | `src/events/notifier.ts` |
| Outbox (owner-scoped, idempotent) | `src/db/repositories/events.ts` |
| Attempts, leases, atomic completion | `src/db/repositories/deliveries.ts` |
| Schema change | `migrations/0005_event_delivery.sql` |
| Event generation on execution | `src/scheduler/executor.ts` (`persistSuccess`, `persistFailure`, `recordPlannedEvents`) |

## Idempotency

- Event id is the id of the persisted outbox row (`evt_…`), sent in the body as
  `eventId` and in the header `x-pricetrack-event-id`.
- `outbound_events` is unique on `(execution_id, event_type)` **and** on
  `idempotency_key` (migration 0005). `createOrGet` inserts with
  `on conflict do nothing`, so a race resolves to the row that won.
- `webhook_deliveries` is unique on `(event_id, attempt)`; attempt numbers are dense.
- A replay reuses the event id and idempotency key, so the receiver answers
  `duplicate` instead of acting twice.
- **Not exactly-once.** Transport is at-least-once: a send whose response was lost
  after the receiver processed it *will* be retried. Duplicate *effects* are
  prevented by the receiver's dedupe, not by the sender.

## Retry and failure management

`src/events/delivery-policy.ts`, all pure functions:

| Condition | Reason recorded | Disposition |
|---|---|---|
| Abort/timeout | `timeout` | retry |
| Connection error | `connection_error` | retry |
| HTTP 408 | `request_timeout` | retry |
| HTTP 429 | `rate_limited` | retry, honouring `Retry-After` |
| HTTP 5xx | `http_5xx` | retry |
| HTTP 401/403 | `authentication_failed` | **permanent** |
| HTTP 400/413 | `invalid_payload` | **permanent** |
| HTTP 422 (`refused`) | `refused_by_receiver` | **permanent** |
| HTTP 404/405/410 | `not_found` | **permanent** |
| 2xx with unparseable/unknown body (Price Track kind) | `invalid_acknowledgement` | retry |
| Destination rejected by SSRF policy / unresolvable | `destination_rejected` | **permanent** |

- Backoff: bounded exponential + positive-only jitter via `computeRetryDelayMs()`
  (`webhook.jitterRatio`, default 0.2). Jitter is additive, so a retry is never
  scheduled earlier than the deterministic backoff.
- `Retry-After` is parsed as delta-seconds or an HTTP date and clamped to
  `webhook.maxDelaySeconds`; it wins only when longer than the backoff.
- The next attempt's due time is persisted in `webhook_deliveries.scheduled_at`
  (the `available_at`), so retry timing survives a restart.
- Max attempts = `min(webhook.maxAttempts, webhook.deadLetterAfterAttempts)`.
  Exhaustion dead-letters the event: row kept, `delivery_status = dead_letter`,
  still pullable via `GET /api/v1/events`, replayable.
- A delivery failure never touches `monitor_executions` or `monitor_jobs`: the
  notifier writes only to `webhook_deliveries` and `outbound_events`.

## Concurrency and leases

- `DeliveryRepository.claimDue` claims with `FOR UPDATE SKIP LOCKED` and stamps
  `lease_owner`/`lease_expires_at` in the same statement — atomic, so two workers
  cannot claim the same attempt.
- Claim orders by `scheduled_at`, then by event `sequence`, and the worker sends
  each monitor's attempts sequentially within a tick: per-monitor ordering is
  preserved, different monitors go in parallel.
- An event whose `delivery_status` is no longer `pending` is excluded at claim
  time, so a delivered event is never re-sent by the worker.
- `completeDelivery` updates the attempt row and the event row in one statement
  (CTE), so there is no window where the event is still `pending` after the
  receiver accepted it.
- A lapsed lease is reclaimable with no operator action; `releaseExpiredLeases`
  and `backfillMissingAttempts` run in the startup recovery sweep in `src/main.ts`.
- A worker never releases another worker's live lease.

## Security and ownership

- `outbound_events.owner_id` is copied from the monitor's owner at write time and
  is never caller-supplied.
- `GET /api/v1/events`, `GET /api/v1/events/:eventId` and
  `POST /api/v1/events/:eventId/replay` are owner-scoped. A foreign event id is
  reported as `NOT_FOUND`, not `FORBIDDEN`, so its existence is not disclosed.
- An unknown or foreign cursor in `?after=` resolves to "nothing", not "everything".
- `requeueForOwner` puts the owner predicate in the UPDATE itself.
- When the Price Track receiver is configured it is the only destination: a
  monitor's `callbackUrl` is not used, and a caller-supplied `callbackUrl` on
  replay is refused with `400 VALIDATION_ERROR`.
- The destination is re-validated with `assertUrlAllowed()` at **send** time, not
  only at registration, so a callback URL cannot become an SSRF vector later.
- Credentials come from configuration only (`PRICE_TRACK_SUPPLIER_SECRET`); the
  secret is never logged and never echoed in an API response. Logs record only
  `{kind, host, path}`.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PRICE_TRACK_API_URL` | empty | Base URL of the main app |
| `PRICE_TRACK_SUPPLIER_ID` | empty | Supplier UUID in the receiver path |
| `PRICE_TRACK_SUPPLIER_SECRET` | empty | The per-supplier HMAC key |
| `WEBHOOK_DELIVERY_ENABLED` | `true` | Master switch |
| `WEBHOOK_JITTER_RATIO` | `0.2` | Positive-only jitter fraction |
| `WEBHOOK_LEASE_SECONDS` | `60` | Delivery lease length |
| `WEBHOOK_MAX_ATTEMPTS` / `WEBHOOK_DEAD_LETTER_AFTER_ATTEMPTS` | `6` | Effective budget is the smaller |
| `WEBHOOK_BASE_DELAY_SECONDS` / `WEBHOOK_MAX_DELAY_SECONDS` | `30` / `3600` | Backoff bounds |

Delivery to Price Track is enabled only when all three `PRICE_TRACK_*` values are
set. Otherwise events go to the monitor's `callbackUrl` over the generic contract
(any 2xx is accepted, unsigned by Price Track's key — this is the development form).

## Deployment requirements

1. Apply `migrations/0005_event_delivery.sql` (the service runs it on start when
   `RUN_MIGRATIONS_ON_START=true`).
2. Create a supplier in Price Track (`admin_add_supplier`), set it live
   (`admin_supplier` action `live`), and copy the returned key into
   `PRICE_TRACK_SUPPLIER_SECRET`.
3. Set `PRICE_TRACK_API_URL` and `PRICE_TRACK_SUPPLIER_ID` to that supplier.
4. Ensure the `productId` in a monitor is the Price Track listing id the receiver
   knows (`private.supplier_pages`), or the receiver answers `422 unknown_product`.
5. The receiver requires `currency: AUD` and `confidence >= 0.6`; a monitor
   configured otherwise will be permanently refused.

## Main Price Track changes required

**None outstanding.** `price.monitor.changed` and `price.monitor.intervention` are
accepted by `public.supplier_event` as of
`supabase/migrations/20261225001000_supplier_event_types.sql` (acknowledged
`200 {result:"noted"}`, recorded in `supplier_events`, no price written).

**Still a main-app follow-up (not a blocker):** `supplier_events.result` records
`accepted/checked/noted/refused`, but there is no operator surface that shows a
`price.monitor.changed` decision or an intervention, or the new
`change_noted`/`intervention_noted` reasons. Reading them is a main-app UI change.

## Verified by tests

- `test/integration/event-delivery.test.ts` — 44 scenarios against real
  PostgreSQL, a real local HTTP receiver speaking the supplier contract, real
  leases and the real retry worker. Covers event creation, signed delivery,
  acknowledgement parsing, retry/backoff/Retry-After, leases and recovery
  (including destination-aware backfill), duplicates and replay, owner isolation,
  changed/intervention events and queue visibility.
- `test/unit/` — 218 tests, including `computeRetryDelayMs` boundaries, jitter,
  Retry-After and permanent-failure handling.
- Receiver semantics verified against a real PostgreSQL database: both new event
  types are persisted, deduplicated on `(supplier_id, event_id)` and write no feed
  or price; an unknown type still answers `400 unknown_event_type`.

## Retry numbering (one convention)

`computeRetryDelayMs({ attempt })` takes the **ordinal of the retry being
scheduled** (1 = the first retry). With `WEBHOOK_BASE_DELAY_SECONDS=30`:

| Retry | Delay |
|---|---:|
| 1st | 30 s |
| 2nd | 60 s |
| 3rd | 120 s |
| 4th | 240 s |

`WebhookNotifier` passes the attempt that just failed (`delivery.attempt`), so
attempt 1 → retry 1 → 30 s. The executor passes `attempt + 1` for the same reason
(its `attempt` counts retries already made). Both paths therefore compute the same
delay for equivalent retry states.
