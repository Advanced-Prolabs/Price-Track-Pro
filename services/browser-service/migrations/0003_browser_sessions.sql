-- Retailer browser sessions.
--
-- A session is the service's record of one persistent Chromium profile that
-- belongs to one retailer for one owner (the Price Track account that asked for
-- it). It is what makes the browser a shopper rather than a scraper: cookies,
-- localStorage and consent choices established once keep working across runs.
--
-- Two invariants matter and are enforced here:
--   * a profile belongs to exactly one owner, so two unrelated users never
--     share a cookie jar (unique on owner_id, profile_id);
--   * a monitor may be bound to at most one active session (session_id), and
--     the binding is cleared when the session is retired.
--
-- No cookie, token or storage value is ever stored in this table. The row holds
-- only bookkeeping: ids, timestamps, counts and a health state. The session
-- material itself lives in the encrypted snapshot under BROWSER_STORAGE_DIR.

create table if not exists browser_sessions (
  id                              uuid primary key default gen_random_uuid(),
  session_id                      text not null unique,
  -- The Price Track account this session belongs to. Never shared across owners.
  owner_id                        text not null,
  retailer_domain                 text not null,
  profile_id                      text not null,
  -- Session health as recorded by the session manager.
  health                          text not null default 'new'
                                    check (health in ('new', 'healthy', 'expired', 'needs_interaction', 'failed', 'retired')),
  -- Whether the profile on disk holds cookies / localStorage right now.
  cookies_available               boolean not null default false,
  storage_available               boolean not null default false,
  cookie_count                    integer not null default 0,
  origin_count                    integer not null default 0,
  created_at                      timestamptz not null default now(),
  last_successful_navigation_at   timestamptz,
  last_used_at                    timestamptz,
  last_error_code                 text,
  last_error_message              text,
  -- When the session expires without a successful navigation, and when a
  -- cleanup sweep actually removed the profile directory.
  expires_at                      timestamptz,
  cleanup_state                   text not null default 'none'
                                    check (cleanup_state in ('none', 'pending', 'cleaned')),
  cleaned_at                      timestamptz,
  -- Free-form, non-sensitive: e.g. which consent button was accepted.
  metadata                        jsonb not null default '{}'::jsonb,
  updated_at                      timestamptz not null default now()
);

-- One profile directory can never be claimed by two owners.
create unique index if not exists browser_sessions_owner_profile_idx
  on browser_sessions (owner_id, profile_id);

-- The common lookup: sessions for a retailer, newest first.
create index if not exists browser_sessions_domain_idx
  on browser_sessions (retailer_domain, created_at desc);

-- Expiry and cleanup sweeps read only the rows that can still be cleaned.
create index if not exists browser_sessions_expiry_idx
  on browser_sessions (expires_at)
  where cleanup_state <> 'cleaned';

-- A monitor may be bound to a session (the one the user established for it).
alter table monitor_jobs add column if not exists session_id text references browser_sessions (session_id)
  on delete set null;

-- When the service stops a monitor because a human is needed (a CAPTCHA, a
-- login wall), the reason is recorded here so a caller can tell "paused by the
-- user" from "waiting for the user to do something in the browser".
alter table monitor_jobs add column if not exists intervention_required boolean not null default false;
alter table monitor_jobs add column if not exists intervention_reason  text;
alter table monitor_jobs add column if not exists intervention_at      timestamptz;

create index if not exists monitor_jobs_session_idx
  on monitor_jobs (session_id)
  where session_id is not null;

comment on table browser_sessions is 'Persistent browser profile bookkeeping per retailer and owner. Holds no cookies or tokens.';
comment on column browser_sessions.profile_id is 'Chromium user-data directory name under BROWSER_STORAGE_DIR.';
comment on column browser_sessions.expires_at is 'UTC time after which the session is treated as expired without a successful navigation.';
comment on column monitor_jobs.session_id is 'Retailer browser session bound to this monitor, when the user established one.';
comment on column monitor_jobs.intervention_required is 'True when a human must complete an interaction before monitoring can resume.';
