-- Price Track Browser Service — initial schema.
-- All timestamps are timestamptz and stored in UTC. Timestamps are never interpreted
-- using the server or container timezone.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- retailer_profiles: one row per retailer domain. The adapter key selects the
-- in-process adapter; settings holds per-retailer overrides.
-- ---------------------------------------------------------------------------
create table if not exists retailer_profiles (
  id                text primary key,
  domain            text not null,
  retailer_name     text not null,
  adapter_key       text not null default 'generic',
  default_currency  char(3) not null default 'AUD',
  settings          jsonb not null default '{}'::jsonb,
  enabled           boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint retailer_profiles_domain_uidx unique (domain),
  constraint retailer_profiles_domain_format check (domain ~ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$')
);

comment on table retailer_profiles is 'Retailer-specific configuration; adapter_key maps to a registered adapter in the browser engine.';

-- ---------------------------------------------------------------------------
-- extraction_rules: selector sets usable without a monitor specific config.
-- A rule with retailer_profile_id null applies to any domain matching its domain.
-- ---------------------------------------------------------------------------
create table if not exists extraction_rules (
  id                   text primary key,
  retailer_profile_id  text references retailer_profiles(id) on delete cascade,
  domain               text not null,
  rule_name            text not null,
  priority             integer not null default 100,
  price_selectors      jsonb not null default '[]'::jsonb,
  availability_selectors jsonb not null default '[]'::jsonb,
  exclude_selectors    jsonb not null default '[]'::jsonb,
  currency_hint        char(3),
  price_json_paths     jsonb not null default '[]'::jsonb,
  notes                text,
  enabled              boolean not null default true,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint extraction_rules_domain_priority_uidx unique (domain, rule_name, priority)
);

create index if not exists extraction_rules_domain_idx
  on extraction_rules (domain, priority) where enabled;

-- ---------------------------------------------------------------------------
-- monitor_jobs: the system of record for monitoring registrations and the
-- durable schedule. next_run_at (UTC) is the only scheduling state, so the
-- schedule survives restarts without any in-memory timer.
-- ---------------------------------------------------------------------------
create table if not exists monitor_jobs (
  id                    text primary key,
  product_id            text not null,
  product_name          text,
  url                   text not null,
  domain                text not null,
  frequency_seconds     integer not null,
  currency              char(3) not null,
  status                text not null default 'active',
  enabled               boolean not null default true,
  callback_url          text not null,
  extraction            jsonb not null default '{}'::jsonb,
  metadata              jsonb not null default '{}'::jsonb,
  next_run_at           timestamptz,
  last_run_at           timestamptz,
  last_status           text,
  last_error_code       text,
  consecutive_failures  integer not null default 0,
  lease_owner           text,
  lease_expires_at      timestamptz,
  registered_at         timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  paused_at             timestamptz,
  deleted_at            timestamptz,
  constraint monitor_jobs_status_check check (status in ('active', 'paused', 'deleted')),
  constraint monitor_jobs_frequency_check check (frequency_seconds between 10 and 2592000),
  constraint monitor_jobs_currency_check check (currency ~ '^[A-Z]{3}$'),
  constraint monitor_jobs_paused_needs_timestamp check (
    (status = 'paused' and paused_at is not null) or status <> 'paused'
  )
);

-- The scheduler scans only live, active monitors with a due time.
create index if not exists monitor_jobs_due_idx
  on monitor_jobs (next_run_at)
  where deleted_at is null and status = 'active' and enabled;

create index if not exists monitor_jobs_product_idx on monitor_jobs (product_id) where deleted_at is null;
create index if not exists monitor_jobs_status_idx on monitor_jobs (status) where deleted_at is null;

comment on column monitor_jobs.lease_owner is 'Worker identity holding the scheduling lease for this monitor.';
comment on column monitor_jobs.lease_expires_at is 'UTC time after which another worker may take over an abandoned lease.';

-- ---------------------------------------------------------------------------
-- monitor_executions: every execution attempt, successful or not.
-- The partial unique index guarantees the same monitor is never executing
-- twice at once, even across multiple service replicas or after a restart.
-- ---------------------------------------------------------------------------
create table if not exists monitor_executions (
  id                text primary key,
  monitor_id        text not null references monitor_jobs(id) on delete cascade,
  trigger           text not null default 'scheduled',
  status            text not null default 'queued',
  attempt           integer not null default 0,
  scheduled_for     timestamptz not null default now(),
  available_at      timestamptz not null default now(),
  started_at        timestamptz,
  finished_at       timestamptz,
  duration_ms       integer,
  http_status       integer,
  error_code        text,
  error_message     text,
  price             numeric(14, 2),
  currency          char(3),
  availability      text,
  confidence        numeric(4, 3),
  extraction_method text,
  source_url        text,
  strategy          text,
  observation_id    uuid,
  diagnostics       jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint monitor_executions_trigger_check check (trigger in ('scheduled', 'manual', 'retry')),
  constraint monitor_executions_status_check check (status in ('queued', 'running', 'success', 'ambiguous', 'failed', 'cancelled'))
);

create unique index if not exists monitor_executions_one_active_idx
  on monitor_executions (monitor_id)
  where status in ('queued', 'running');

create index if not exists monitor_executions_monitor_time_idx
  on monitor_executions (monitor_id, created_at desc);

create index if not exists monitor_executions_ready_idx
  on monitor_executions (available_at)
  where status = 'queued';

create index if not exists monitor_executions_status_idx on monitor_executions (status, created_at desc);

-- ---------------------------------------------------------------------------
-- price_observations: confirmed, extracted price points. Only created for
-- successful or ambiguous extractions — a failed execution never writes a
-- price. execution_id is unique so an execution can never be recorded twice.
-- ---------------------------------------------------------------------------
create table if not exists price_observations (
  id                uuid primary key default gen_random_uuid(),
  monitor_id        text not null references monitor_jobs(id) on delete cascade,
  execution_id      text not null references monitor_executions(id) on delete cascade,
  product_id        text not null,
  price             numeric(14, 2) not null,
  currency          char(3) not null,
  price_type        text not null default 'current',
  rrp               numeric(14, 2),
  availability      text,
  confidence        numeric(4, 3) not null default 0,
  extraction_method text not null,
  source_url        text not null,
  observed_at       timestamptz not null,
  product_title      text,
  candidates        jsonb not null default '[]'::jsonb,
  raw               jsonb not null default '{}'::jsonb,
  created_at        timestamptz not null default now(),
  constraint price_observations_execution_uidx unique (execution_id),
  constraint price_observations_confidence_check check (confidence >= 0 and confidence <= 1),
  constraint price_observations_price_check check (price > 0),
  constraint price_observations_price_type_check check (price_type in ('current', 'promotional', 'rrp', 'ambiguous'))
);

create index if not exists price_observations_monitor_time_idx
  on price_observations (monitor_id, observed_at desc);

create index if not exists price_observations_product_time_idx
  on price_observations (product_id, observed_at desc);

-- ---------------------------------------------------------------------------
-- outbound_events: the persistent outbound queue. Every execution creates
-- exactly one event before any delivery is attempted, so no result is lost
-- when the receiving application is unavailable.
-- sequence is a monotonic cursor used by the pull API.
-- ---------------------------------------------------------------------------
create table if not exists outbound_events (
  id              text primary key,
  sequence        bigserial not null,
  event_type      text not null,
  execution_id    text not null references monitor_executions(id) on delete cascade,
  monitor_id      text not null references monitor_jobs(id) on delete cascade,
  product_id      text,
  payload         jsonb not null,
  delivery_status text not null default 'pending',
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint outbound_events_execution_type_uidx unique (execution_id, event_type),
  constraint outbound_events_delivery_status_check check (delivery_status in ('pending', 'delivered', 'dead_letter'))
);

create unique index if not exists outbound_events_sequence_uidx on outbound_events (sequence);
create index if not exists outbound_events_cursor_idx on outbound_events (sequence);
create index if not exists outbound_events_monitor_idx on outbound_events (monitor_id, created_at desc);
create index if not exists outbound_events_pending_idx on outbound_events (delivery_status) where delivery_status = 'pending';

-- ---------------------------------------------------------------------------
-- webhook_deliveries: one row per delivery attempt of one event.
-- A retry inserts a new row; the outbound event stays pending until a row
-- records a 2xx response or the attempt budget is exhausted.
-- ---------------------------------------------------------------------------
create table if not exists webhook_deliveries (
  id                uuid primary key default gen_random_uuid(),
  event_id          text not null references outbound_events(id) on delete cascade,
  callback_url      text not null,
  attempt           integer not null default 1,
  status            text not null default 'pending',
  scheduled_at      timestamptz not null default now(),
  attempted_at      timestamptz,
  response_status   integer,
  response_body     text,
  error_message     text,
  duration_ms       integer,
  signature_sha256  text,
  lease_owner       text,
  lease_expires_at  timestamptz,
  next_attempt_at   timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint webhook_deliveries_status_check check (status in ('pending', 'delivered', 'failed', 'dead_letter')),
  constraint webhook_deliveries_attempt_check check (attempt >= 1),
  constraint webhook_deliveries_event_attempt_uidx unique (event_id, attempt)
);

create index if not exists webhook_deliveries_due_idx
  on webhook_deliveries (scheduled_at)
  where status = 'pending';

create index if not exists webhook_deliveries_event_idx on webhook_deliveries (event_id, attempt desc);

-- ---------------------------------------------------------------------------
-- service_audit_logs: who called which endpoint and what happened.
-- The API key is stored only as a SHA-256 fingerprint.
-- ---------------------------------------------------------------------------
create table if not exists service_audit_logs (
  id              bigserial primary key,
  occurred_at     timestamptz not null default now(),
  actor           text not null,
  action          text not null,
  method          text,
  path            text,
  status_code     integer,
  request_id      text,
  remote_ip       text,
  entity_type     text,
  entity_id       text,
  metadata        jsonb not null default '{}'::jsonb
);

create index if not exists service_audit_logs_time_idx on service_audit_logs (occurred_at desc);
create index if not exists service_audit_logs_entity_idx on service_audit_logs (entity_type, entity_id);

-- ---------------------------------------------------------------------------
-- service_instances: worker heartbeats. Lets the status endpoint report which
-- replicas are alive and when the scheduler last ticked.
-- ---------------------------------------------------------------------------
create table if not exists service_instances (
  instance_id       text primary key,
  role              text not null,
  started_at        timestamptz not null default now(),
  last_heartbeat_at timestamptz not null default now(),
  metadata          jsonb not null default '{}'::jsonb
);

-- ---------------------------------------------------------------------------
-- schema_migrations: recorded by the migration runner.
-- ---------------------------------------------------------------------------
create table if not exists schema_migrations (
  id          text primary key,
  applied_at  timestamptz not null default now(),
  checksum    text not null
);
