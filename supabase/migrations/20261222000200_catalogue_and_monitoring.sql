-- Shared catalogue and price history, private monitoring, jobs and notifications.
create extension if not exists pg_trgm with schema extensions;

create type public.stock_status as enum ('in_stock', 'out_of_stock', 'preorder', 'backorder', 'limited', 'unknown');
create type public.observation_status as enum
  ('confirmed', 'probable', 'unverified', 'extraction_failed', 'blocked', 'product_unavailable', 'price_changed_unexpectedly', 'rejected');
create type public.job_status as enum ('queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled');
create type public.delivery_status as enum ('pending', 'sending', 'sent', 'delivered', 'failed', 'suppressed', 'unsubscribed');

create table public.retailers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  homepage text,
  is_curated boolean not null default false,
  known_issues text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger touch before update on public.retailers for each row execute function private.touch();
create table public.retailer_domains (
  domain text primary key check (domain = lower(domain)),
  retailer_id uuid not null references public.retailers on delete cascade
);
create index on public.retailer_domains (retailer_id);
create table public.retailer_access_policies (
  retailer_id uuid primary key references public.retailers on delete cascade,
  -- unreviewed: low-rate checks only, and always subject to robots.txt.
  access text not null default 'unreviewed' check (access in ('allowed', 'unreviewed', 'restricted', 'disabled')),
  terms_url text,
  reviewed_at timestamptz,
  reviewed_by uuid,
  review_note text,
  allow_browser boolean not null default true,
  allow_shared_history boolean not null default true,
  min_interval_minutes int not null default 720 check (min_interval_minutes >= 15),
  max_concurrency int not null default 1 check (max_concurrency between 1 and 10),
  min_delay_seconds int not null default 10 check (min_delay_seconds >= 1),
  blocked_until timestamptz,
  last_request_at timestamptz,
  updated_at timestamptz not null default now()
);
create trigger touch before update on public.retailer_access_policies for each row execute function private.touch();
create table public.retailer_adapters (
  retailer_id uuid primary key references public.retailers on delete cascade,
  adapter_id text not null default 'generic',
  version text,
  enabled boolean not null default true,
  last_validated_at timestamptz,
  last_success_at timestamptz,
  last_failure_at timestamptz,
  last_failure_reason text
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  family_id uuid,
  name text not null,
  brand text,
  brand_key text,
  model text,
  category text,
  colour text,
  size text,
  specifications jsonb not null default '{}',
  image_url text,
  identity_confidence int not null default 0 check (identity_confidence between 0 and 100),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table public.products is 'One row per exact variant. Variants of one product share family_id and are never merged.';
create index products_name_trgm on public.products using gin (name extensions.gin_trgm_ops);
create index on public.products (family_id);
create trigger touch before update on public.products for each row execute function private.touch();
create table public.product_identifiers (
  type text not null check (type in ('gtin', 'brand_model')),
  value text not null,
  product_id uuid not null references public.products on delete cascade,
  primary key (type, value, product_id)
);
create index on public.product_identifiers (product_id);

create table public.product_listings (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers,
  product_id uuid references public.products on delete set null,
  url text not null,
  variant_key text not null default '',
  variant_label text,
  title text,
  identity jsonb not null default '{}',
  match_status text not null default 'unmatched' check (match_status in ('unmatched', 'matched', 'review', 'confirmed')),
  match_confidence int not null default 0,
  match_basis text,
  current_cents int,
  currency text,
  previous_cents int,
  original_cents int,
  discount_pct numeric(5,1),
  stock public.stock_status not null default 'unknown',
  previous_stock public.stock_status not null default 'unknown',
  low_cents int,
  low_at timestamptz,
  high_cents int,
  first_confirmed_at timestamptz,
  last_confirmed_at timestamptz,
  price_changed_at timestamptz,
  last_checked_at timestamptz,
  last_status public.observation_status,
  last_reason text,
  held_cents int,
  held_count int not null default 0,
  consecutive_failures int not null default 0,
  next_check_at timestamptz,
  created_at timestamptz not null default now(),
  unique (url, variant_key)
);
create index on public.product_listings (product_id);
create index on public.product_listings (retailer_id);
create index on public.product_listings (next_check_at) where next_check_at is not null;

create table public.product_match_reviews (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.product_listings on delete cascade,
  suggested_product_id uuid references public.products on delete cascade,
  raised_by uuid references public.profiles on delete set null,
  origin text not null check (origin in ('system', 'customer')),
  note text check (char_length(note) <= 1000),
  status text not null default 'open' check (status in ('open', 'accepted', 'rejected')),
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.product_match_reviews (status, created_at);
create index on public.product_match_reviews (listing_id);
create index on public.product_match_reviews (suggested_product_id);
create index on public.product_match_reviews (raised_by);

create table public.monitored_products (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  product_id uuid references public.products on delete set null,
  name text not null check (char_length(name) between 1 and 200),
  status text not null default 'active' check (status in ('active', 'paused')),
  interval_minutes int not null check (interval_minutes >= 15),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.monitored_products (user_id);
create index on public.monitored_products (product_id);
create trigger touch before update on public.monitored_products for each row execute function private.touch();
create table public.monitored_listings (
  monitored_product_id uuid references public.monitored_products on delete cascade,
  listing_id uuid references public.product_listings,
  start_cents int,
  created_at timestamptz not null default now(),
  primary key (monitored_product_id, listing_id)
);
create index on public.monitored_listings (listing_id);

create table public.monitoring_rules (
  id uuid primary key default gen_random_uuid(),
  monitored_product_id uuid not null references public.monitored_products on delete cascade,
  type text not null check (type in ('price_below', 'price_above', 'drop_pct', 'rise_pct', 'new_low', 'back_in_stock', 'cheapest_retailer', 'discount_pct')),
  scope text not null default 'any' check (scope in ('any', 'listing', 'cheapest', 'all')),
  listing_id uuid references public.product_listings,
  threshold_cents int check (threshold_cents > 0),
  threshold_pct numeric(5,2) check (threshold_pct > 0 and threshold_pct <= 1000),
  baseline text not null default 'previous' check (baseline in ('start', 'previous')),
  channels text[] not null default '{in_app,email}' check (channels <@ '{in_app,email,sms}'::text[] and cardinality(channels) > 0),
  cooldown_hours int not null default 12 check (cooldown_hours between 0 and 720),
  status text not null default 'active' check (status in ('active', 'paused', 'suspended')),
  suspended_until timestamptz,
  armed boolean not null default true,
  last_triggered_at timestamptz,
  last_triggered_cents int,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (type not in ('price_below', 'price_above') or threshold_cents is not null),
  check (type not in ('drop_pct', 'rise_pct', 'discount_pct') or threshold_pct is not null),
  check ((scope <> 'listing' and type <> 'cheapest_retailer') or listing_id is not null)
);
create index on public.monitoring_rules (monitored_product_id);
create index on public.monitoring_rules (listing_id);
create trigger touch before update on public.monitoring_rules for each row execute function private.touch();

create table public.monitoring_jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('preview', 'monitor', 'recheck')),
  listing_id uuid references public.product_listings on delete cascade,
  preview_id uuid,
  retailer_id uuid references public.retailers on delete cascade,
  status public.job_status not null default 'queued',
  priority int not null default 100,
  run_at timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 4,
  locked_by text,
  locked_until timestamptz,
  last_error text,
  result_status public.observation_status,
  duration_ms int,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
-- At most one waiting or running check per listing, however many customers want it.
create unique index one_live_job_per_listing on public.monitoring_jobs (listing_id) where status in ('queued', 'running') and listing_id is not null;
create index monitoring_jobs_ready on public.monitoring_jobs (priority, run_at) where status = 'queued';
create index on public.monitoring_jobs (status, finished_at);
create index on public.monitoring_jobs (retailer_id) where status = 'running';

create table public.url_previews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  url text not null check (char_length(url) <= 2000),
  variant_key text not null default '',
  status text not null default 'pending' check (status in ('pending', 'ready', 'failed', 'accepted', 'rejected')),
  listing_id uuid references public.product_listings on delete set null,
  result jsonb,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index on public.url_previews (user_id, created_at desc);
create index on public.url_previews (listing_id);
alter table public.monitoring_jobs add foreign key (preview_id) references public.url_previews on delete cascade;
create index on public.monitoring_jobs (preview_id);

create table public.price_observations (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.product_listings,
  retailer_id uuid not null references public.retailers,
  product_id uuid references public.products on delete set null,
  -- One job can never write two observations, even if it is delivered twice.
  job_id uuid unique,
  observed_at timestamptz not null default now(),
  status public.observation_status not null,
  amount_cents int check (amount_cents > 0),
  currency text,
  original_cents int,
  discount_pct numeric(5,1),
  member_cents int,
  delivery_cents int,
  stock public.stock_status not null default 'unknown',
  confidence int not null default 0 check (confidence between 0 and 100),
  method text check (method in ('api', 'static', 'browser', 'human')),
  adapter_id text,
  adapter_version text,
  variant_key text not null default '',
  source_url text not null,
  reason text,
  signals jsonb not null default '{}',
  reviewed_by uuid,
  reviewed_at timestamptz,
  check (status not in ('confirmed', 'probable') or (amount_cents is not null and currency is not null))
);
create index on public.price_observations (listing_id, observed_at desc);
create index observations_confirmed on public.price_observations (listing_id, observed_at desc) include (amount_cents) where status = 'confirmed';
create index observations_held on public.price_observations (observed_at desc) where status = 'price_changed_unexpectedly';
create index on public.price_observations (product_id);
create index on public.price_observations (retailer_id, observed_at desc);
create table public.price_validation_results (
  observation_id uuid references public.price_observations on delete cascade,
  check_name text not null, passed boolean not null, detail text, primary key (observation_id, check_name)
);
create table public.price_history_aggregates (
  listing_id uuid references public.product_listings,
  day date not null,
  min_cents int not null, max_cents int not null, close_cents int not null, observations int not null, currency text not null,
  primary key (listing_id, day)
);
create table public.extraction_diagnostics (
  id uuid primary key default gen_random_uuid(),
  job_id uuid references public.monitoring_jobs on delete cascade,
  listing_id uuid references public.product_listings on delete cascade,
  url text not null, final_url text, http_status int, reason text, detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on public.extraction_diagnostics (created_at);
create index on public.extraction_diagnostics (listing_id);
create index on public.extraction_diagnostics (job_id);
create table public.extraction_metrics (
  retailer_id uuid references public.retailers on delete cascade,
  day date not null, method text not null, status public.observation_status not null,
  runs int not null default 0, total_ms bigint not null default 0, total_confidence bigint not null default 0,
  primary key (retailer_id, day, method, status)
);
create table public.worker_heartbeats (
  worker_id text primary key, kind text not null, version text, started_at timestamptz not null, last_seen_at timestamptz not null, stats jsonb not null default '{}'
);

create table public.notification_preferences (
  user_id uuid primary key references public.profiles on delete cascade,
  email_alerts boolean not null default true,
  sms_alerts boolean not null default false,
  quiet_start time, quiet_end time,
  updated_at timestamptz not null default now()
);
create trigger touch before update on public.notification_preferences for each row execute function private.touch();
create table public.alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  rule_id uuid references public.monitoring_rules on delete set null,
  monitored_product_id uuid references public.monitored_products on delete cascade,
  listing_id uuid references public.product_listings,
  observation_id uuid references public.price_observations,
  rule_type text not null,
  price_cents int, previous_cents int, threshold_cents int, threshold_pct numeric(5,2), currency text,
  created_at timestamptz not null default now(),
  unique (rule_id, observation_id)
);
create index on public.alerts (user_id, created_at desc);
create index on public.alerts (monitored_product_id);
create index on public.alerts (listing_id);
create index on public.alerts (observation_id);
create table public.notification_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  category text not null check (category in ('price_alert', 'account', 'billing', 'service', 'marketing')),
  alert_id uuid references public.alerts on delete cascade,
  title text not null, body text not null, link text,
  dedupe_key text not null unique,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.notification_events (user_id, created_at desc);
create index on public.notification_events (alert_id);
create table public.notification_deliveries (
  id uuid primary key default gen_random_uuid(),
  event_id uuid references public.notification_events on delete cascade,
  user_id uuid not null references public.profiles on delete cascade,
  channel text not null check (channel in ('email', 'sms')),
  template text not null,
  data jsonb not null default '{}',
  status public.delivery_status not null default 'pending',
  provider text, provider_message_id text,
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz, delivered_at timestamptz,
  unique (event_id, channel)
);
create index deliveries_ready on public.notification_deliveries (next_attempt_at) where status in ('pending', 'sending');
create index on public.notification_deliveries (user_id, channel, created_at desc);
create index on public.notification_deliveries (provider_message_id);
