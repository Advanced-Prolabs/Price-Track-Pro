-- Reliable event delivery (P6).
--
-- Three gaps existed before this migration:
--
--   * an outbound event carried no owner and no observation reference, so
--     "does this event belong to the caller asking for it?" could not be
--     answered. Without an owner every /api/v1/events call was global;
--   * an event had no schema version and no idempotency key, so a receiver
--     could not tell a new event from a replayed one on its own terms;
--   * a delivery row recorded the HTTP status but not what the receiver
--     actually said (accepted / checked / noted / refused), so an invalid or
--     negative acknowledgement could not be distinguished from success.
--
-- Everything is additive: existing rows keep working, the new columns are
-- nullable or have a default, and the backfill derives owner/observation from
-- rows that already exist.

alter table outbound_events add column if not exists owner_id text;
alter table outbound_events add column if not exists observation_id uuid;
alter table outbound_events add column if not exists schema_version integer not null default 1;
alter table outbound_events add column if not exists idempotency_key text;

-- Backfill: an event belongs to the owner of the monitor that produced it.
update outbound_events e
   set owner_id = m.owner_id
  from monitor_jobs m
 where m.id = e.monitor_id
   and e.owner_id is null
   and m.owner_id is not null;

-- Backfill: an event points at the observation its execution recorded.
update outbound_events e
   set observation_id = x.observation_id
  from monitor_executions x
 where x.id = e.execution_id
   and e.observation_id is null
   and x.observation_id is not null;

create index if not exists outbound_events_owner_idx on outbound_events (owner_id, sequence desc);
create index if not exists outbound_events_monitor_sequence_idx on outbound_events (monitor_id, sequence asc);

-- A stable idempotency key per event. Unique so the same key can never be
-- stored twice, even if two writers race: the database is the backstop, not
-- application code.
create unique index if not exists outbound_events_idempotency_uidx
  on outbound_events (idempotency_key)
  where idempotency_key is not null;

alter table webhook_deliveries add column if not exists destination_kind text not null default 'generic';
alter table webhook_deliveries add column if not exists ack_result text;
alter table webhook_deliveries add column if not exists ack_reason text;
alter table webhook_deliveries add column if not exists ack_duplicate boolean;
alter table webhook_deliveries add column if not exists failure_reason text;
alter table webhook_deliveries add column if not exists idempotency_key text;

alter table webhook_deliveries drop constraint if exists webhook_deliveries_destination_kind_check;
alter table webhook_deliveries
  add constraint webhook_deliveries_destination_kind_check
  check (destination_kind in ('price_track', 'generic'));

comment on column outbound_events.owner_id is 'Authenticated API key fingerprint that owns the monitor this event came from.';
comment on column outbound_events.observation_id is 'Price observation this event reports, when the execution recorded one.';
comment on column outbound_events.schema_version is 'Payload schema version. Bumped when the payload shape changes incompatibly.';
comment on column outbound_events.idempotency_key is 'Stable key identifying this event, sent to the receiver so a replay is recognised.';
comment on column webhook_deliveries.destination_kind is 'Which receiver contract this attempt targets: price_track (supplier endpoint) or generic.';
comment on column webhook_deliveries.ack_result is 'What the receiver said: accepted, checked, noted, refused, or ok for a legacy endpoint.';
comment on column webhook_deliveries.ack_reason is 'Machine-readable reason the receiver gave, when it refused or qualified the message.';
comment on column webhook_deliveries.ack_duplicate is 'True when the receiver reported it had already processed this event.';
comment on column webhook_deliveries.failure_reason is 'Retry classification: timeout, rate_limited, http_5xx, authentication_failed, invalid_acknowledgement, refused_by_receiver, ...';
