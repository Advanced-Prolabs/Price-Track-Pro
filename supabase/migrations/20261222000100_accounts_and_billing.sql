-- Accounts, roles, plans, trials, legal records and audit.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;
-- Nothing is reachable through the API unless a later statement grants it.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke execute on functions from anon, authenticated;

create type public.account_status as enum ('active', 'suspended', 'closing');
create type public.subscription_status as enum ('active', 'past_due', 'cancelled', 'expired', 'incomplete');
create type public.trial_status as enum ('active', 'expired', 'converted', 'suspended', 'revoked');

create function private.touch() returns trigger language plpgsql set search_path = '' as $$
begin new.updated_at := now(); return new; end $$;

create table public.profiles (
  id uuid primary key references auth.users on delete cascade,
  display_name text check (char_length(display_name) <= 80),
  timezone text not null default 'Australia/Sydney',
  phone_e164 text check (phone_e164 ~ '^\+[1-9]\d{7,14}$'),
  phone_verified_at timestamptz,
  status public.account_status not null default 'active',
  status_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index profiles_verified_phone on public.profiles (phone_e164) where phone_verified_at is not null;
create trigger touch before update on public.profiles for each row execute function private.touch();

create table public.phone_verifications (
  user_id uuid primary key references public.profiles on delete cascade,
  phone_e164 text not null,
  code_hash text not null,
  attempts int not null default 0,
  sent_count int not null default 1,
  window_started_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table public.roles (code text primary key, name text not null, description text not null);
create table public.permissions (code text primary key, description text not null);
create table public.role_permissions (
  role_code text references public.roles on delete cascade,
  permission_code text references public.permissions on delete cascade,
  primary key (role_code, permission_code)
);
create table public.user_roles (
  user_id uuid references public.profiles on delete cascade,
  role_code text references public.roles,
  granted_by uuid,
  granted_at timestamptz not null default now(),
  primary key (user_id, role_code)
);

create table public.subscription_plans (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[a-z][a-z0-9_]{1,30}$'),
  name text not null,
  description text not null default '',
  price_cents int not null check (price_cents >= 0),
  currency text not null default 'AUD',
  gst_inclusive boolean not null default true,
  billing_interval text not null default 'month' check (billing_interval in ('month', 'year')),
  max_products int not null check (max_products >= 0),
  max_listings_per_product int not null check (max_listings_per_product > 0),
  min_interval_minutes int not null check (min_interval_minutes >= 15),
  sms_per_month int not null default 0 check (sms_per_month >= 0),
  history_days int not null check (history_days > 0),
  features text[] not null default '{}',
  is_trial boolean not null default false,
  is_public boolean not null default true,
  sort_order int not null default 0,
  provider_price_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index one_trial_plan on public.subscription_plans (is_trial) where is_trial;
create trigger touch before update on public.subscription_plans for each row execute function private.touch();

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  plan_id uuid not null references public.subscription_plans,
  status public.subscription_status not null,
  source text not null check (source in ('provider', 'admin_grant')),
  provider text,
  provider_customer_id text,
  provider_subscription_id text unique,
  current_period_start timestamptz not null,
  current_period_end timestamptz not null,
  grace_until timestamptz,
  cancel_at_period_end boolean not null default false,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index one_live_subscription on public.subscriptions (user_id) where status in ('active', 'past_due');
create index on public.subscriptions (plan_id);
create trigger touch before update on public.subscriptions for each row execute function private.touch();

create table public.trial_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references public.profiles on delete set null,
  -- Kept after an account is deleted so the same address cannot start a second trial.
  email_hash text not null unique,
  status public.trial_status not null default 'active',
  started_at timestamptz not null default now(),
  ends_at timestamptz not null,
  risk_flags text[] not null default '{}',
  reminded_7d_at timestamptz,
  reminded_1d_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.trial_records (status, ends_at);

create table public.payment_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_event_id text not null,
  event_type text not null,
  user_id uuid references public.profiles on delete set null,
  payload jsonb not null default '{}',
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  error text,
  unique (provider, provider_event_id)
);
create index on public.payment_events (user_id);

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles on delete set null,
  subscription_id uuid references public.subscriptions on delete set null,
  provider text not null,
  provider_invoice_id text not null,
  number text,
  status text not null check (status in ('draft', 'open', 'paid', 'void', 'uncollectible', 'refunded', 'partially_refunded')),
  total_cents int not null,
  gst_cents int not null default 0,
  refunded_cents int not null default 0,
  currency text not null default 'AUD',
  hosted_url text,
  issued_at timestamptz not null,
  paid_at timestamptz,
  unique (provider, provider_invoice_id)
);
create index on public.invoices (user_id, issued_at desc);
create index on public.invoices (subscription_id);

create table public.coupons (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  percent_off int check (percent_off between 1 and 100),
  amount_off_cents int check (amount_off_cents > 0),
  duration_months int check (duration_months > 0),
  max_redemptions int,
  redemptions int not null default 0,
  expires_at timestamptz,
  active boolean not null default true,
  provider_coupon_id text,
  created_at timestamptz not null default now(),
  check ((percent_off is null) <> (amount_off_cents is null))
);

create table public.legal_documents (
  kind text not null check (kind in ('terms', 'privacy', 'acceptable_use')),
  version text not null,
  status text not null default 'draft' check (status in ('draft', 'published', 'retired')),
  requires_reacceptance boolean not null default false,
  effective_at timestamptz not null default now(),
  primary key (kind, version)
);
create table public.terms_acceptances (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  kind text not null,
  version text not null,
  method text not null,
  accepted_at timestamptz not null default now(),
  foreign key (kind, version) references public.legal_documents,
  unique (user_id, kind, version)
);
create table public.privacy_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  purpose text not null check (purpose in ('marketing_email', 'marketing_sms', 'sms_alerts')),
  granted boolean not null,
  wording text not null,
  method text not null,
  created_at timestamptz not null default now()
);
create index on public.privacy_consents (user_id, purpose, created_at desc);

create table public.system_settings (
  key text primary key,
  value jsonb not null,
  description text not null,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
create table public.feature_flags (
  key text primary key, enabled boolean not null default false, description text not null, updated_by uuid, updated_at timestamptz not null default now()
);

create table public.administrator_audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  target_type text not null,
  target_id text,
  before jsonb,
  after jsonb,
  reason text,
  created_at timestamptz not null default now()
);
create index on public.administrator_audit_logs (created_at desc);
create index on public.administrator_audit_logs (target_type, target_id);
create table public.security_events (
  id bigint generated always as identity primary key,
  user_id uuid,
  kind text not null,
  severity text not null default 'info' check (severity in ('info', 'warning', 'critical')),
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on public.security_events (created_at desc);
create function private.immutable() returns trigger language plpgsql set search_path = '' as $$
begin raise exception 'audit records cannot be changed'; end $$;
create trigger immutable before update or delete on public.administrator_audit_logs for each row execute function private.immutable();
create trigger immutable_truncate before truncate on public.administrator_audit_logs for each statement execute function private.immutable();

create table public.support_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles on delete set null,
  category text not null check (category in ('question', 'complaint', 'billing', 'wrong_price', 'wrong_match', 'privacy', 'other')),
  subject text not null check (char_length(subject) between 3 and 150),
  message text not null check (char_length(message) between 3 and 5000),
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved')),
  assigned_to uuid,
  resolution text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.support_requests (user_id);
create index on public.support_requests (status, created_at);
create trigger touch before update on public.support_requests for each row execute function private.touch();

create table private.rate_limits (
  bucket text not null, window_start timestamptz not null, hits int not null default 0, primary key (bucket, window_start)
);
