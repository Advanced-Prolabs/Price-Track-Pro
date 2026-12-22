-- Browser intelligence: saved knowledge of each store, a person's review queue, a visible browser for operators,
-- page designs, adapter health, scheduling profiles, and what browsing costs.
-- Nothing here may hold a password, a cookie, a payment session or a customer's own data.

-- Store knowledge --------------------------------------------------------------------------------------------------------
create table public.retailer_adapter_versions (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  revision int not null,
  status text not null default 'proposed' check (status in ('proposed', 'testing', 'tested', 'failed', 'active', 'retired', 'rejected')),
  origin text not null check (origin in ('discovery', 'repair', 'operator')),
  config jsonb not null check (jsonb_typeof(config) = 'object' and pg_column_size(config) < 20000),
  basis text[] not null default '{}',
  source_url text,
  created_by uuid,
  approved_by uuid, approved_at timestamptz, retired_at timestamptz,
  created_at timestamptz not null default now(),
  unique (retailer_id, revision),
  -- No rule reads prices for customers until a person has approved it.
  check (status not in ('active', 'retired') or (approved_by is not null and approved_at is not null))
);
comment on table public.retailer_adapter_versions is 'How to read a store, kept as data and never as code. Only an approved version is used for customers.';
create unique index one_active_version on public.retailer_adapter_versions (retailer_id) where status = 'active';
-- Pages whose right price a person confirmed. Every new version is replayed against them without visiting the store.
create table public.adapter_test_pages (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  listing_id uuid references public.product_listings on delete set null,
  url text not null, variant_key text not null default '',
  expected_cents int not null check (expected_cents > 0),
  picked_selector text,
  snapshot bytea not null check (octet_length(snapshot) <= 1600000),
  confirmed_by uuid not null, created_at timestamptz not null default now()
);
create index on public.adapter_test_pages (retailer_id, created_at desc);
create index on public.adapter_test_pages (listing_id);
create table public.adapter_tests (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references public.retailer_adapter_versions on delete cascade,
  page_id uuid references public.adapter_test_pages on delete cascade,
  url text not null, variant_key text not null default '',
  status text not null default 'queued' check (status in ('queued', 'passed', 'failed', 'unproven')),
  cents int, expected_cents int, reason text, method text, confidence int, duration_ms int, browser_ms int,
  created_at timestamptz not null default now(), finished_at timestamptz
);
create index on public.adapter_tests (version_id, created_at);
create index on public.adapter_tests (page_id);
-- The shape of pages that were read well. No text, prices or addresses are kept here.
create table public.page_templates (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  fingerprint text not null, features text[] not null, seen int not null default 1,
  first_seen_at timestamptz not null default now(), last_seen_at timestamptz not null default now(),
  unique (retailer_id, fingerprint)
);
alter table public.retailer_adapters
  add column active_version_id uuid references public.retailer_adapter_versions on delete set null,
  add column health text not null default 'unknown' check (health in ('unknown', 'good', 'watch', 'poor')),
  add column health_reason text,
  add column browser_needed int not null default 0,
  add column prefer_browser_until timestamptz,
  add column refusals int not null default 0;
create index on public.retailer_adapters (active_version_id);
create table public.adapter_health_daily (
  retailer_id uuid not null references public.retailers on delete cascade, day date not null,
  runs int not null default 0, confirmed int not null default 0, selector_misses int not null default 0, identity_mismatches int not null default 0, currency_mismatches int not null default 0,
  structure_changes int not null default 0, restrictions int not null default 0, failures int not null default 0,
  -- Visits also count discovery and tests, because they use the browser too.
  visits int not null default 0, browser_visits int not null default 0, total_ms bigint not null default 0, browser_ms bigint not null default 0, bytes bigint not null default 0, total_confidence bigint not null default 0,
  primary key (retailer_id, day)
);

-- Review queue -----------------------------------------------------------------------------------------------------------
create table public.review_tasks (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('new_store', 'ambiguous_price', 'product_mismatch', 'page_changed', 'restricted_access', 'failed_extraction', 'adapter_update')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'resolved', 'dismissed')),
  -- What the task is about. One open task covers every repeat of the same problem.
  subject text not null,
  retailer_id uuid references public.retailers on delete cascade,
  listing_id uuid references public.product_listings on delete cascade,
  version_id uuid references public.retailer_adapter_versions on delete cascade,
  domain text, url text, reason text, detail jsonb not null default '{}',
  occurrences int not null default 1,
  assigned_to uuid, resolved_by uuid, resolution text,
  created_at timestamptz not null default now(), last_seen_at timestamptz not null default now(), resolved_at timestamptz
);
create unique index one_open_task on public.review_tasks (kind, subject) where status in ('open', 'in_progress');
create index on public.review_tasks (status, last_seen_at desc);
create index on public.review_tasks (listing_id);
create index on public.review_tasks (retailer_id);
create index on public.review_tasks (version_id);

create table public.browser_sessions (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  listing_id uuid references public.product_listings on delete set null,
  task_id uuid references public.review_tasks on delete set null,
  url text not null, variant_key text not null default '',
  opened_by uuid not null,
  status text not null default 'requested' check (status in ('requested', 'opening', 'open', 'closed', 'failed')),
  view jsonb not null default '{}', result jsonb, pick jsonb, steps int not null default 0,
  -- Working copies. They are cleared soon after the session ends.
  shot bytea, snapshot bytea,
  end_reason text,
  created_at timestamptz not null default now(), opened_at timestamptz, updated_at timestamptz not null default now(), ended_at timestamptz
);
create unique index one_live_session on public.browser_sessions ((true)) where status in ('requested', 'opening', 'open');
create index on public.browser_sessions (created_at desc);
create index on public.browser_sessions (retailer_id);
create index on public.browser_sessions (listing_id);
create index on public.browser_sessions (task_id);
create table public.browser_session_actions (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.browser_sessions on delete cascade,
  kind text not null check (kind in ('click', 'pick', 'scroll', 'back', 'reload', 'look', 'read', 'close')),
  params jsonb not null default '{}', status text not null default 'queued' check (status in ('queued', 'done', 'failed')),
  created_by uuid not null, created_at timestamptz not null default now(), done_at timestamptz
);
create index on public.browser_session_actions (session_id, id);
create table public.diagnostic_shots (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  listing_id uuid not null references public.product_listings on delete cascade,
  job_id uuid references public.monitoring_jobs on delete set null,
  day date not null, image bytea not null check (octet_length(image) <= 1500000), created_at timestamptz not null default now(),
  unique (listing_id, day)
);
create index on public.diagnostic_shots (created_at desc);
create index on public.diagnostic_shots (retailer_id);
create index on public.diagnostic_shots (job_id);
create table public.browser_workers (reader_id text primary key, started_at timestamptz not null, last_seen_at timestamptz not null default now(), stats jsonb not null default '{}');

-- Scheduling -------------------------------------------------------------------------------------------------------------
create table public.monitoring_profiles (
  code text primary key check (code in ('standard', 'active', 'high_interest', 'event')), name text not null, description text not null,
  minutes int not null check (minutes between 60 and 10080), priority int not null, updated_at timestamptz not null default now()
);
insert into public.monitoring_profiles (code, name, description, minutes, priority) values
  ('standard', 'Standard', 'Quiet products', 1440, 0), ('active', 'Active', 'Prices that change often, or several people watching', 720, 10),
  ('high_interest', 'High interest', 'Close to a target price, or many people and a changing price', 360, 25), ('event', 'Event', 'A big change or a return to stock in the last two days', 180, 40);
create table public.retailer_promotions (
  id uuid primary key default gen_random_uuid(), name text not null check (char_length(name) between 2 and 80),
  -- Empty means every store.
  retailer_id uuid references public.retailers on delete cascade,
  starts_at timestamptz not null, ends_at timestamptz not null, created_by uuid, created_at timestamptz not null default now(),
  check (ends_at > starts_at and ends_at < starts_at + interval '60 days')
);
create index on public.retailer_promotions (ends_at);
create index on public.retailer_promotions (retailer_id);
insert into public.retailer_promotions (name, starts_at, ends_at) values
  ('Boxing Day sales', '2026-12-26 00:00+11', '2027-01-01 00:00+11'), ('End of financial year', '2027-06-15 00:00+10', '2027-07-01 00:00+10'), ('Black Friday', '2027-11-26 00:00+11', '2027-11-30 00:00+11');
alter table public.product_listings add column check_profile text not null default 'standard' references public.monitoring_profiles, add column check_reason text, add column restocked_at timestamptz;
create index on public.product_listings (check_profile);

alter table public.monitoring_jobs add column subject_id uuid, add column payload jsonb not null default '{}';
alter table public.monitoring_jobs drop constraint monitoring_jobs_kind_check;
alter table public.monitoring_jobs add constraint monitoring_jobs_kind_check check (kind in ('preview', 'monitor', 'recheck', 'discover', 'adapter_test', 'human'));
create index on public.monitoring_jobs (subject_id) where subject_id is not null;

insert into public.system_settings (key, value, description) values
  ('daily_browser_minutes', '600', 'Browser time that scheduled checks may use each day, in minutes'),
  ('operator_session_minutes', '15', 'Longest time an operator''s browser stays open'), ('operator_idle_minutes', '4', 'An unused operator''s browser closes after this many minutes'),
  ('hosting_cost_usd_month', '32', 'Monthly hosting cost used to estimate the cost of each check, in US dollars'),
  ('auto_discovery', 'true', 'Study a new store by itself and suggest how to read it. A person still approves every suggestion');

do $$ declare t text; begin
  foreach t in array array['retailer_adapter_versions', 'adapter_test_pages', 'adapter_tests', 'page_templates', 'adapter_health_daily', 'review_tasks', 'browser_sessions', 'browser_session_actions', 'diagnostic_shots', 'browser_workers', 'monitoring_profiles', 'retailer_promotions'] loop
    execute format('alter table public.%I enable row level security', t); execute format('revoke all on public.%I from anon, authenticated', t); execute format('grant all on public.%I to service_role', t);
  end loop;
  foreach t in array array['retailer_adapter_versions', 'monitoring_profiles', 'retailer_promotions'] loop
    execute format('create trigger log_change after insert or update or delete on public.%I for each row execute function private.log_change()', t);
  end loop;
end $$;

-- Working functions ------------------------------------------------------------------------------------------------------
create function private.browser_ms_today() returns bigint language sql stable security definer set search_path = '' as
$$ select coalesce(sum(browser_ms), 0)::bigint from public.adapter_health_daily where day = (now() at time zone 'Australia/Sydney')::date $$;
/* Whether a page may be visited at this moment: the store's policy, its switch, and any pause after a refusal. */
create function private.may_visit(p_retailer uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.retailer_access_policies ap join public.retailer_adapters ra using (retailer_id) where ap.retailer_id = p_retailer and private.may_check(ap.access) and ra.enabled and (ap.blocked_until is null or ap.blocked_until < now())) $$;
create function private.on_store(p_retailer uuid, p_url text) returns boolean language sql stable security definer set search_path = '' as $$
  select p_url ~* '^https://[a-z0-9.-]+(/|$)' and char_length(p_url) <= 2000 and exists (select 1 from public.retailer_domains d, lower(substring(p_url from '^https://([^/?#:@]+)')) h where d.retailer_id = p_retailer and (h = d.domain or right(h, char_length(d.domain) + 1) = '.' || d.domain)) $$;

/* Same rules as before. Pages with something happening go first, and quiet pages wait once the day's browser time is used. */
create or replace function private.enqueue_due_checks(max_rows int) returns int language plpgsql security definer set search_path = '' as $$
declare n int; spent boolean;
begin
  if private.setting('monitoring_enabled', 'true') <> 'true' then return 0; end if;
  spent := private.browser_ms_today() >= (private.setting('daily_browser_minutes', '600'))::text::bigint * 60000;
  with due as (
    select l.id, l.retailer_id, w.watchers, w.priority_plan, l.last_status, mp.priority as boost from public.product_listings l join public.monitoring_profiles mp on mp.code = l.check_profile
    join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and private.may_check(ap.access) and (ap.blocked_until is null or ap.blocked_until < now())
    join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled and (not spent or ra.prefer_browser_until is null or ra.prefer_browser_until < now())
    cross join lateral (select count(*) as watchers, bool_or('priority' = any (sp.features)) as priority_plan from public.monitored_listings ml
      join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e
      join public.subscription_plans sp on sp.id = e.plan_id where ml.listing_id = l.id) w
    where l.next_check_at <= now() and w.watchers > 0
      and not exists (select 1 from public.monitoring_jobs j where j.listing_id = l.id and j.status in ('queued', 'running'))
    order by mp.priority desc, l.next_check_at limit max_rows)
  insert into public.monitoring_jobs (kind, listing_id, retailer_id, priority)
  select case when d.last_status = 'price_changed_unexpectedly' then 'recheck' else 'monitor' end, d.id, d.retailer_id,
    case when d.last_status = 'price_changed_unexpectedly' then 10 else 100 - least(d.watchers, 20) - d.boost - case when d.priority_plan then 20 else 0 end end from due d
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

create function private.raise_task(p_kind text, p_subject text, p_retailer uuid, p_listing uuid, p_version uuid, p_domain text, p_url text, p_reason text, p_detail jsonb) returns uuid language sql security definer set search_path = '' as $$
  insert into public.review_tasks as t (kind, subject, retailer_id, listing_id, version_id, domain, url, reason, detail) values (p_kind, p_subject, p_retailer, p_listing, p_version, p_domain, left(p_url, 2000), p_reason, coalesce(p_detail, '{}'))
  on conflict (kind, subject) where status in ('open', 'in_progress') do update set occurrences = t.occurrences + 1, last_seen_at = now(), reason = excluded.reason, detail = excluded.detail, url = excluded.url returning id $$;

/* Saves a suggestion and queues its tests: pages a person has labelled, replayed, and other product pages, visited one at a time. */
create function private.add_version(p_retailer uuid, p_origin text, p_config jsonb, p_basis text[], p_url text, p_by uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare v uuid; same record;
begin
  perform pg_advisory_xact_lock(hashtext('version:' || p_retailer));
  -- The same suggestion is not made twice.
  select id, status into same from public.retailer_adapter_versions where retailer_id = p_retailer and config = p_config and status in ('proposed', 'testing', 'tested', 'active') order by revision desc limit 1;
  if same.id is not null then return same.id; end if;
  insert into public.retailer_adapter_versions (retailer_id, revision, origin, config, basis, source_url, created_by)
    values (p_retailer, (select coalesce(max(revision), 0) + 1 from public.retailer_adapter_versions where retailer_id = p_retailer), p_origin, p_config, p_basis, p_url, p_by) returning id into v;
  perform private.queue_tests(v, null);
  perform private.raise_task('adapter_update', 'version:' || v, p_retailer, null, v, null, p_url, p_origin, '{}');
  return v;
end $$;
create function private.queue_tests(p_version uuid, p_urls text[]) returns int language plpgsql security definer set search_path = '' as $$
declare v public.retailer_adapter_versions; n int := 0; r record; t uuid;
begin
  select * into v from public.retailer_adapter_versions where id = p_version for update;
  if p_urls is null then
    for r in select id, url, variant_key from public.adapter_test_pages where retailer_id = v.retailer_id order by created_at desc limit 10 loop
      insert into public.adapter_tests (version_id, page_id, url, variant_key) values (v.id, r.id, r.url, r.variant_key) returning id into t;
      insert into public.monitoring_jobs (kind, subject_id, priority, max_attempts) values ('adapter_test', t, 40, 2); n := n + 1;
    end loop;
  end if;
  if private.may_visit(v.retailer_id) then
    for r in select url, variant_key from (select u as url, '' as variant_key, now() as at from unnest(p_urls) u
        union all select l.url, l.variant_key, l.last_confirmed_at from public.product_listings l where p_urls is null and l.retailer_id = v.retailer_id and l.last_status = 'confirmed' and l.url is distinct from v.source_url) x order by at desc limit 5 loop
      insert into public.adapter_tests (version_id, url, variant_key) values (v.id, r.url, r.variant_key) returning id into t;
      insert into public.monitoring_jobs (kind, subject_id, retailer_id, priority, max_attempts) values ('adapter_test', t, v.retailer_id, 40, 2); n := n + 1;
    end loop;
  end if;
  if n > 0 and v.status in ('proposed', 'tested', 'failed') then update public.retailer_adapter_versions set status = 'testing' where id = v.id; end if;
  return n;
end $$;
/* Judges a version once its tests have ended, on the latest result for each page. */
create function private.settle_version(p_version uuid) returns text language plpgsql security definer set search_path = '' as $$
declare s text; ok int; bad int; waiting int;
begin
  perform 1 from public.retailer_adapter_versions where id = p_version for update;
  select count(*) filter (where status = 'passed'), count(*) filter (where status = 'failed'), count(*) filter (where status = 'queued') into ok, bad, waiting
    from (select distinct on (url, variant_key) status from public.adapter_tests where version_id = p_version order by url, variant_key, created_at desc, id) x;
  s := case when waiting > 0 then 'testing' when bad > 0 then 'failed' when ok >= 3 then 'tested' else 'proposed' end;
  update public.retailer_adapter_versions set status = s where id = p_version and status in ('proposed', 'testing', 'tested', 'failed');
  return s;
end $$;

create function private.recover_browser() returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.browser_sessions set status = 'failed', end_reason = 'reader_unavailable', ended_at = now() where status in ('requested', 'opening') and created_at < now() - interval '3 minutes';
  update public.browser_sessions set status = 'closed', end_reason = 'time_limit', ended_at = now() where status = 'open' and (opened_at < now() - make_interval(mins => (private.setting('operator_session_minutes', '15'))::text::int + 1) or updated_at < now() - make_interval(mins => (private.setting('operator_idle_minutes', '4'))::text::int + 1));
  update public.browser_sessions set shot = null, snapshot = null where ended_at < now() - interval '1 hour' and (shot is not null or snapshot is not null);
  -- A test whose job died can never finish by itself.
  update public.adapter_tests t set status = 'unproven', reason = 'the test could not be run', finished_at = now() where t.status = 'queued' and t.created_at < now() - interval '5 minutes' and not exists (select 1 from public.monitoring_jobs j where j.subject_id = t.id and j.status in ('queued', 'running'));
  perform private.settle_version(id) from public.retailer_adapter_versions v where status = 'testing' and not exists (select 1 from public.adapter_tests t where t.version_id = v.id and t.status = 'queued');
end $$;
create function private.browser_maintenance() returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.diagnostic_shots where created_at < now() - interval '14 days' or id in (select id from public.diagnostic_shots order by created_at desc offset 200);
  delete from public.browser_sessions where ended_at < now() - interval '90 days';
  delete from public.review_tasks where status in ('resolved', 'dismissed') and resolved_at < now() - interval '180 days';
  delete from public.page_templates where last_seen_at < now() - interval '180 days';
  delete from public.adapter_tests where created_at < now() - interval '180 days' and version_id in (select id from public.retailer_adapter_versions where status in ('retired', 'rejected', 'failed'));
  delete from public.adapter_test_pages where id in (select id from (select id, row_number() over (partition by retailer_id order by created_at desc) as k from public.adapter_test_pages) x where k > 10);
  delete from public.browser_workers where last_seen_at < now() - interval '7 days';
  delete from public.retailer_promotions where ends_at < now() - interval '400 days';
end $$;

/* supported: read well lately. review: works partly or needs a person. closed: the store does not allow it. untested: no evidence. */
create function private.store_support(p_retailer uuid) returns text language sql stable security definer set search_path = '' as $$
  select case when ap.access in ('restricted', 'disabled') or not ra.enabled or ap.blocked_until > now() then 'closed'
    when h.runs is null or h.runs = 0 then 'untested'
    when h.confirmed >= 0.8 * h.runs and (select count(distinct listing_id) from public.price_observations o where o.retailer_id = p_retailer and o.status = 'confirmed' and o.method <> 'human' and o.observed_at > now() - interval '30 days') >= 3 then 'supported' else 'review' end
  from public.retailer_access_policies ap join public.retailer_adapters ra using (retailer_id) left join lateral (select sum(runs) as runs, sum(confirmed) as confirmed from public.adapter_health_daily d where d.retailer_id = p_retailer and d.day > (now() at time zone 'Australia/Sydney')::date - 30) h on true where ap.retailer_id = p_retailer $$;

-- Administration: reading ------------------------------------------------------------------------------------------------
create function public.admin_browser_overview(p_days int default 14) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare d int := least(greatest(coalesce(p_days, 14), 1), 90); today date := (now() at time zone 'Australia/Sydney')::date;
begin
  perform private.require('operations.read');
  return (with h as (select * from public.adapter_health_daily where day > today - d),
    t as (select coalesce(sum(runs), 0) as runs, coalesce(sum(confirmed), 0) as confirmed, coalesce(sum(visits), 0) as visits, coalesce(sum(browser_visits), 0) as browser_visits, coalesce(sum(browser_ms), 0) as browser_ms, coalesce(sum(bytes), 0) as bytes, coalesce(sum(total_ms), 0) as total_ms, count(distinct day) as active_days, min(day) as first_day from h)
    select jsonb_build_object(
      'readers', (select coalesce(jsonb_agg(to_jsonb(x) order by x.last_seen_at desc), '[]') from (select *, last_seen_at > now() - interval '90 seconds' as online from public.browser_workers where last_seen_at > now() - interval '1 day') x),
      'totals', (select to_jsonb(t) from t),
      'days', (select jsonb_agg(jsonb_build_object('day', g::date, 'minutes', round(coalesce(x.ms, 0) / 60000.0, 1), 'visits', coalesce(x.v, 0)) order by g) from generate_series(today - d + 1, today, interval '1 day') g left join (select day, sum(browser_ms) ms, sum(visits) v from h group by day) x on x.day = g::date),
      'today_minutes', round(private.browser_ms_today() / 60000.0, 1), 'limit_minutes', private.setting('daily_browser_minutes', '600'),
      'cost_month', private.setting('hosting_cost_usd_month', '32'), 'days_counted', (select greatest(1, least(d, today - coalesce(first_day, today) + 1)) from t),
      'active_products', (select count(distinct coalesce(l.product_id, l.id)) from public.product_listings l where exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' where ml.listing_id = l.id)),
      'tasks', (select coalesce(jsonb_object_agg(kind, n), '{}') from (select kind, count(*) as n from public.review_tasks where status in ('open', 'in_progress') group by kind) x),
      'support', (select coalesce(jsonb_object_agg(s, n), '{}') from (select private.store_support(id) as s, count(*) as n from public.retailers group by 1) x),
      'waiting_approval', (select count(*) from public.retailer_adapter_versions where status = 'tested'),
      'session', (select to_jsonb(x) from (select id, url, opened_by = auth.uid() as mine, status, created_at from public.browser_sessions where status in ('requested', 'opening', 'open') limit 1) x),
      'settings', (select jsonb_object_agg(key, value) from public.system_settings where key in ('daily_browser_minutes', 'operator_session_minutes', 'operator_idle_minutes', 'hosting_cost_usd_month', 'auto_discovery')))
    );
end $$;

create function public.admin_store_intelligence(p_id uuid default null) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare today date := (now() at time zone 'Australia/Sydney')::date;
begin
  perform private.require('operations.read');
  return (select coalesce(jsonb_agg(to_jsonb(x) order by x.runs desc, x.name), '[]') from (
    select r.id, r.name, (select min(domain) from public.retailer_domains where retailer_id = r.id) as domain, r.known_issues, private.store_support(r.id) as support, ap.access, ap.review_note, ap.blocked_until, ap.min_delay_seconds, ap.min_interval_minutes, ra.enabled, ra.adapter_id, ra.version, ra.health, ra.health_reason, ra.last_success_at, ra.last_failure_at, ra.last_failure_reason, ra.last_validated_at,
      ra.prefer_browser_until > now() as prefers_browser, v.revision as active_revision, v.approved_at, private.may_visit(r.id) as may_visit,
      coalesce(h.runs, 0) as runs, coalesce(h.confirmed, 0) as confirmed, round(h.total_ms / nullif(h.visits, 0)) as avg_ms, round(h.total_confidence / nullif(h.runs, 0)) as avg_confidence, coalesce(h.selector_misses, 0) as selector_misses, coalesce(h.identity_mismatches, 0) as identity_mismatches, coalesce(h.currency_mismatches, 0) as currency_mismatches,
      coalesce(h.structure_changes, 0) as structure_changes, coalesce(h.restrictions, 0) as restrictions, coalesce(h.browser_visits, 0) as browser_visits,
      (select count(*) from public.product_listings l where l.retailer_id = r.id) as listings, (select count(*) from public.review_tasks t where t.retailer_id = r.id and t.status in ('open', 'in_progress')) as open_tasks, (select count(*) from public.page_templates t where t.retailer_id = r.id) as templates,
      (select count(*) from public.retailer_adapter_versions t where t.retailer_id = r.id and t.status in ('proposed', 'testing', 'tested')) as pending_versions,
      case when p_id is not null then jsonb_build_object(
        'versions', (select coalesce(jsonb_agg(to_jsonb(y) order by y.revision desc), '[]') from (select w.id, w.revision, w.status, w.origin, w.config, w.basis, w.source_url, w.created_at, w.approved_at, w.retired_at, (select coalesce(display_name, 'An administrator') from public.profiles where id = w.approved_by) as approved_by,
          (select coalesce(jsonb_agg(to_jsonb(z) order by z.created_at), '[]') from (select distinct on (url, variant_key) id, url, page_id is not null as labelled, status, cents, expected_cents, reason, method, confidence, duration_ms, created_at, finished_at from public.adapter_tests where version_id = w.id order by url, variant_key, created_at desc, id) z) as tests
          from public.retailer_adapter_versions w where w.retailer_id = r.id order by w.revision desc limit 20) y),
        'pages', (select coalesce(jsonb_agg(to_jsonb(y)), '[]') from (select id, url, expected_cents, created_at from public.adapter_test_pages where retailer_id = r.id order by created_at desc) y),
        'designs', (select coalesce(jsonb_agg(to_jsonb(y)), '[]') from (select id, features, seen, first_seen_at, last_seen_at from public.page_templates where retailer_id = r.id order by last_seen_at desc limit 10) y),
        'days', (select coalesce(jsonb_agg(to_jsonb(y) - 'retailer_id' order by y.day), '[]') from (select * from public.adapter_health_daily where retailer_id = r.id and day > today - 14) y)) end as detail
    from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id join public.retailer_adapters ra on ra.retailer_id = r.id left join public.retailer_adapter_versions v on v.id = ra.active_version_id
    left join lateral (select sum(runs) runs, sum(confirmed) confirmed, sum(total_ms) total_ms, sum(visits) visits, sum(browser_visits) browser_visits, sum(total_confidence) total_confidence, sum(selector_misses) selector_misses, sum(identity_mismatches) identity_mismatches, sum(currency_mismatches) currency_mismatches, sum(structure_changes) structure_changes, sum(restrictions) restrictions
      from public.adapter_health_daily d where d.retailer_id = r.id and d.day > today - 30) h on true
    where p_id is null or r.id = p_id order by h.runs desc nulls last, r.name limit 300) x);
end $$;

create function public.admin_review_tasks(p_status text default 'open', p_kind text default '', p_id uuid default null, p_page int default 1) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return (with hit as (select t.* from public.review_tasks t where case when p_id is not null then t.id = p_id else (case when p_status = 'open' then t.status in ('open', 'in_progress') else t.status in ('resolved', 'dismissed') end) and (coalesce(p_kind, '') = '' or t.kind = p_kind) end)
    select jsonb_build_object('total', (select count(*) from hit), 'counts', (select coalesce(jsonb_object_agg(kind, n), '{}') from (select kind, count(*) as n from public.review_tasks where status in ('open', 'in_progress') group by kind) c),
      'rows', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select h.*, r.name as retailer, l.title, l.current_cents, l.product_id, l.variant_key, h.assigned_to = auth.uid() as mine, (select coalesce(display_name, 'An administrator') from public.profiles where id = h.assigned_to) as assigned_name,
        (select count(*) from public.monitored_listings ml where ml.listing_id = h.listing_id) as watchers, h.retailer_id is not null and private.may_visit(h.retailer_id) as may_visit, v.revision, v.status as version_status,
        case when p_id is not null then jsonb_build_object(
          'readings', (select coalesce(jsonb_agg(to_jsonb(y)), '[]') from (select d.id, d.created_at, d.reason, d.http_status, d.final_url, d.detail, (select s.id from public.diagnostic_shots s where s.job_id = d.job_id) as shot from public.extraction_diagnostics d where d.listing_id = h.listing_id order by d.created_at desc limit 5) y),
          'shot', (select s.id from public.diagnostic_shots s where s.listing_id = h.listing_id order by s.created_at desc limit 1),
          'sessions', (select coalesce(jsonb_agg(to_jsonb(y)), '[]') from (select s.id, s.status, s.end_reason, s.steps, s.created_at, s.ended_at, s.opened_by = auth.uid() as mine from public.browser_sessions s where s.task_id = h.id or h.listing_id is not null and s.listing_id = h.listing_id order by s.created_at desc limit 5) y)) end as more
        from hit h left join public.retailers r on r.id = h.retailer_id left join public.product_listings l on l.id = h.listing_id left join public.retailer_adapter_versions v on v.id = h.version_id
        order by h.last_seen_at desc limit 50 offset 50 * (greatest(coalesce(p_page, 1), 1) - 1)) x)));
end $$;

create function public.admin_browser_session(p_id uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.write');
  return (select to_jsonb(s) - 'shot' - 'snapshot' - 'opened_by' || jsonb_build_object('has_shot', s.shot is not null, 'has_page', s.snapshot is not null, 'mine', s.opened_by = auth.uid(), 'retailer', r.name, 'current_cents', l.current_cents, 'title', l.title,
      'waiting', (select count(*) from public.browser_session_actions a where a.session_id = s.id and a.status = 'queued'), 'closes_at', s.opened_at + make_interval(mins => (private.setting('operator_session_minutes', '15'))::text::int))
    from public.browser_sessions s join public.retailers r on r.id = s.retailer_id left join public.product_listings l on l.id = s.listing_id where s.id = p_id);
end $$;
create function public.admin_shot(p_kind text, p_id uuid) returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if p_kind = 'session' then perform private.require('operations.write'); return (select encode(shot, 'base64') from public.browser_sessions where id = p_id); end if;
  perform private.require('operations.read'); return (select encode(image, 'base64') from public.diagnostic_shots where id = p_id);
end $$;

create function public.admin_browser_diagnostics(p_retailer uuid default null, p_page int default 1) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return (with hit as (select d.*, l.title, l.retailer_id, l.product_id from public.extraction_diagnostics d left join public.product_listings l on l.id = d.listing_id where p_retailer is null or l.retailer_id = p_retailer)
    select jsonb_build_object('total', (select count(*) from hit), 'rows', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select h.*, r.name as retailer, j.duration_ms, j.result_status, (select s.id from public.diagnostic_shots s where s.job_id = h.job_id) as shot
      from hit h left join public.retailers r on r.id = h.retailer_id left join public.monitoring_jobs j on j.id = h.job_id order by h.created_at desc limit 25 offset 25 * (greatest(coalesce(p_page, 1), 1) - 1)) x)));
end $$;

create function public.admin_schedule_summary() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return (with w as (select l.id, l.retailer_id, l.check_profile, l.next_check_at, count(distinct m.user_id) as people, count(*) as watches, extract(epoch from l.next_check_at - l.last_checked_at) / 60 as every from public.product_listings l join public.monitored_listings ml on ml.listing_id = l.id join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' group by l.id)
    select jsonb_build_object(
      'profiles', (select jsonb_agg(to_jsonb(p) || jsonb_build_object('pages', (select count(*) from w where w.check_profile = p.code), 'every', (select round(avg(every)) from w where w.check_profile = p.code and every > 0)) order by p.minutes desc) from public.monitoring_profiles p),
      'promotions', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select p.id, p.name, p.starts_at, p.ends_at, p.retailer_id, r.name as retailer, now() between p.starts_at and p.ends_at as running from public.retailer_promotions p left join public.retailers r on r.id = p.retailer_id where p.ends_at > now() - interval '30 days' order by p.starts_at limit 50) x),
      'pages', (select count(*) from w), 'watches', (select coalesce(sum(watches), 0) from w),
      'ahead', (select jsonb_agg(jsonb_build_object('hour', g, 'n', (select count(*) from w where w.next_check_at >= g and w.next_check_at < g + interval '3 hours')) order by g) from generate_series(date_trunc('hour', now()), now() + interval '21 hours', interval '3 hours') g),
      'due', (select count(*) from w where next_check_at <= now()), 'ready', (select count(*) from public.monitoring_jobs where status = 'queued' and run_at <= now()), 'running', (select count(*) from public.monitoring_jobs where status = 'running'), 'retrying', (select count(*) from public.monitoring_jobs where status = 'queued' and attempts > 0),
      'limit', private.setting('max_concurrent_jobs', '10'), 'slots', (select coalesce(sum((stats ->> 'slots')::int), 0) from public.worker_heartbeats where last_seen_at > now() - interval '2 minutes'), 'today_minutes', round(private.browser_ms_today() / 60000.0, 1), 'limit_minutes', private.setting('daily_browser_minutes', '600'),
      'stores', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select r.id, r.name, ap.min_interval_minutes, ap.min_delay_seconds, ap.max_concurrency, ap.blocked_until, private.may_visit(r.id) as may_visit, (select count(*) from w where w.retailer_id = r.id) as pages, (select round(sum(1440 / greatest(every, ap.min_interval_minutes))) from w where w.retailer_id = r.id and every > 0) as per_day
        from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id where exists (select 1 from w where w.retailer_id = r.id) order by 8 desc limit 50) x),
      'reasons', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select check_reason as reason, count(*) as n from public.product_listings l where check_reason is not null and exists (select 1 from w where w.id = l.id) group by 1 order by 2 desc limit 10) x)));
end $$;

-- Administration: changing ------------------------------------------------------------------------------------------------
create function public.admin_review_task(p_id uuid, p_action text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; t public.review_tasks; s text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into t from public.review_tasks where id = p_id for update; if t.id is null then raise exception 'not_found'; end if;
  s := case p_action when 'start' then 'in_progress' when 'resolve' then 'resolved' when 'dismiss' then 'dismissed' end;
  if s is null then raise exception 'bad_input'; end if;
  if t.status in ('resolved', 'dismissed') or s = t.status and t.assigned_to = auth.uid() then raise exception 'no_change'; end if;
  update public.review_tasks set status = s, assigned_to = coalesce(case when s = 'in_progress' then auth.uid() end, assigned_to), resolved_by = case when s <> 'in_progress' then auth.uid() end, resolved_at = case when s <> 'in_progress' then now() end, resolution = case when s <> 'in_progress' then why end where id = p_id;
  perform private.audit('review.' || p_action, 'review_task', p_id::text, jsonb_build_object('status', t.status), jsonb_build_object('status', s, 'kind', t.kind), why);
end $$;

create function public.admin_open_browser(p_retailer uuid, p_url text, p_listing uuid, p_task uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; id_ uuid; vk text := '';
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_listing is not null then select retailer_id, url, variant_key into p_retailer, p_url, vk from public.product_listings where id = p_listing; end if;
  if p_retailer is null or not private.on_store(p_retailer, p_url) then raise exception 'wrong_store'; end if;
  -- A store that has said no is not opened here either. A person can still look in their own browser.
  if not private.may_visit(p_retailer) then raise exception 'store_closed'; end if;
  if not exists (select 1 from public.browser_workers where last_seen_at > now() - interval '90 seconds') then raise exception 'reader_offline'; end if;
  insert into public.browser_sessions (retailer_id, listing_id, task_id, url, variant_key, opened_by) values (p_retailer, p_listing, p_task, p_url, vk, auth.uid()) returning id into id_;
  if p_task is not null then update public.review_tasks set status = 'in_progress', assigned_to = auth.uid() where id = p_task and status = 'open'; end if;
  perform private.audit('browser.open', 'browser_session', id_::text, null, jsonb_build_object('url', p_url, 'task_id', p_task), why);
  return id_;
exception when unique_violation then raise exception 'session_busy';
end $$;
create function public.admin_browser_action(p_session uuid, p_kind text, p_x int default 0, p_y int default 0) returns void language plpgsql security definer set search_path = '' as $$
declare s public.browser_sessions;
begin
  perform private.require('operations.write');
  select * into s from public.browser_sessions where id = p_session for update;
  if s.id is null then raise exception 'not_found'; end if;
  if s.opened_by <> auth.uid() then raise exception 'not_yours'; end if;
  if s.status not in ('requested', 'opening', 'open') or s.status <> 'open' and p_kind <> 'close' then raise exception 'session_over'; end if;
  if (select count(*) from public.browser_session_actions where session_id = s.id and status = 'queued') >= 3 and p_kind <> 'close' then raise exception 'too_fast'; end if;
  insert into public.browser_session_actions (session_id, kind, params, created_by) values (s.id, p_kind, case when p_kind in ('click', 'pick') then jsonb_build_object('x', least(greatest(p_x, 0), 4000), 'y', least(greatest(p_y, 0), 4000)) when p_kind = 'scroll' then jsonb_build_object('dy', least(greatest(p_y, -3000), 3000)) else '{}' end, auth.uid());
  update public.browser_sessions set steps = steps + 1 where id = s.id;
  if p_kind = 'close' then
    if s.status = 'requested' then update public.browser_sessions set status = 'closed', end_reason = 'closed', ended_at = now() where id = s.id; end if;
    perform private.audit('browser.close', 'browser_session', s.id::text, null, jsonb_build_object('steps', s.steps), null);
  end if;
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

/* A price a person saw. It joins the ordinary pipeline, so history and alerts follow the usual rules. */
create function private.queue_human_price(p_listing uuid, p_cents int, p_stock text, p_why text) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_cents is null or p_cents not between 1 and 100000000 or p_stock is not null and p_stock not in ('in_stock', 'out_of_stock', 'preorder', 'backorder', 'limited', 'unknown') then raise exception 'bad_input'; end if;
  if not exists (select 1 from public.product_listings where id = p_listing) then raise exception 'not_found'; end if;
  -- A check that is only waiting gives way. One that is running finishes first.
  update public.monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'a person entered the price' where listing_id = p_listing and status = 'queued' and kind in ('monitor', 'recheck');
  insert into public.monitoring_jobs (kind, listing_id, priority, payload) values ('human', p_listing, 1, jsonb_build_object('cents', p_cents, 'stock', coalesce(p_stock, 'unknown'), 'by', auth.uid(), 'why', p_why));
exception when unique_violation then raise exception 'check_running';
end $$;
create function public.admin_record_price(p_listing uuid, p_cents int, p_stock text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  perform private.queue_human_price(p_listing, p_cents, p_stock, why);
  perform private.audit('price.record', 'listing', p_listing::text, (select jsonb_build_object('cents', current_cents) from public.product_listings where id = p_listing), jsonb_build_object('cents', p_cents, 'stock', p_stock), why);
end $$;

/* An operator confirms the right price on the page in front of them. It can become a test page, a price and a new rule. */
create function public.admin_confirm_page(p_session uuid, p_cents int, p_record boolean, p_rule boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; s public.browser_sessions; pg uuid;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into s from public.browser_sessions where id = p_session for update;
  if s.id is null then raise exception 'not_found'; end if; if s.opened_by <> auth.uid() then raise exception 'not_yours'; end if;
  if s.snapshot is null then raise exception 'page_not_saved'; end if;
  if p_cents is null or p_cents not between 1 and 100000000 then raise exception 'bad_input'; end if;
  insert into public.adapter_test_pages (retailer_id, listing_id, url, variant_key, expected_cents, picked_selector, snapshot, confirmed_by)
    values (s.retailer_id, s.listing_id, coalesce(s.view ->> 'url', s.url), s.variant_key, p_cents, case when (s.pick ->> 'cents')::int = p_cents then left(s.pick ->> 'selector', 200) end, s.snapshot, auth.uid()) returning id into pg;
  if p_rule then insert into public.monitoring_jobs (kind, subject_id, priority, max_attempts, payload) values ('discover', pg, 30, 2, jsonb_build_object('page_id', pg, 'by', auth.uid())); end if;
  -- The page may have been left for another one, so a price is saved only for the page that was opened.
  if p_record then
    if s.listing_id is null or split_part(coalesce(s.view ->> 'url', s.url), '?', 1) <> split_part(s.url, '?', 1) then raise exception 'other_page'; end if;
    perform private.queue_human_price(s.listing_id, p_cents, null, why);
  end if;
  perform private.audit('browser.confirm_page', 'browser_session', s.id::text, null, jsonb_build_object('cents', p_cents, 'page_id', pg, 'record', p_record, 'rule', p_rule, 'url', coalesce(s.view ->> 'url', s.url)), why);
end $$;

create function public.admin_start_discovery(p_url text, p_domain text, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; rid uuid; d text := lower(trim(p_domain));
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if d is null or d !~ '^([a-z0-9-]+\.)+[a-z]{2,}$' then raise exception 'bad_input'; end if;
  perform pg_advisory_xact_lock(hashtext('retailer:' || d));
  select retailer_id into rid from public.retailer_domains where domain = d;
  if rid is null then
    insert into public.retailers (name, homepage) values (d, 'https://www.' || d) returning id into rid; insert into public.retailer_domains values (d, rid);
    insert into public.retailer_access_policies (retailer_id) values (rid); insert into public.retailer_adapters (retailer_id) values (rid);
  end if;
  if not private.on_store(rid, p_url) then raise exception 'wrong_store'; end if;
  if not private.may_visit(rid) then raise exception 'store_closed'; end if;
  if exists (select 1 from public.monitoring_jobs where kind = 'discover' and retailer_id = rid and status in ('queued', 'running')) then raise exception 'check_running'; end if;
  insert into public.monitoring_jobs (kind, retailer_id, priority, max_attempts, payload) values ('discover', rid, 30, 2, jsonb_build_object('url', p_url, 'by', auth.uid()));
  update public.review_tasks set status = 'resolved', resolved_by = auth.uid(), resolved_at = now(), resolution = 'Store added' where kind = 'new_store' and subject = 'domain:' || d and status in ('open', 'in_progress');
  perform private.audit('store.discover', 'retailer', rid::text, null, jsonb_build_object('url', p_url), why);
  return rid;
end $$;

create function public.admin_adapter_version(p_id uuid, p_action text, p_urls text[], p_reason text) returns int language plpgsql security definer set search_path = '' as $$
declare why text; v public.retailer_adapter_versions; n int := 0; u text; old uuid;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into v from public.retailer_adapter_versions where id = p_id for update; if v.id is null then raise exception 'not_found'; end if;
  if p_action = 'test' then
    if v.status not in ('proposed', 'tested', 'failed') then raise exception 'no_change'; end if;
    p_urls := nullif(array_remove(p_urls, ''), '{}');
    if cardinality(p_urls) > 5 then raise exception 'bad_input'; end if;
    foreach u in array coalesce(p_urls, '{}') loop if not private.on_store(v.retailer_id, u) then raise exception 'wrong_store'; end if; end loop;
    if p_urls is not null and not private.may_visit(v.retailer_id) then raise exception 'store_closed'; end if;
    n := private.queue_tests(v.id, p_urls); if n = 0 then raise exception 'no_test_pages'; end if;
  elsif p_action = 'activate' then
    -- Three different products have to pass and none may fail, whoever asks.
    if v.status <> 'tested' or private.settle_version(v.id) <> 'tested' then raise exception 'not_tested'; end if;
    perform 1 from public.retailer_adapters where retailer_id = v.retailer_id for update;
    update public.retailer_adapter_versions set status = 'retired', retired_at = now() where retailer_id = v.retailer_id and status = 'active' returning id into old;
    update public.retailer_adapter_versions set status = 'active', approved_by = auth.uid(), approved_at = now(), retired_at = null where id = v.id;
    update public.retailer_adapters set active_version_id = v.id, last_validated_at = now(), health = 'unknown', health_reason = null where retailer_id = v.retailer_id;
    update public.review_tasks set status = 'resolved', resolved_by = auth.uid(), resolved_at = now(), resolution = 'Version approved' where (version_id = v.id or kind = 'new_store' and retailer_id = v.retailer_id) and status in ('open', 'in_progress');
    -- Pages that were failing are read again, spaced out as usual.
    select count(*) filter (where private.queue_check(id, 60)) into n from (select l.id from public.product_listings l where l.retailer_id = v.retailer_id and l.last_status in ('extraction_failed', 'unverified') and exists (select 1 from public.monitored_listings ml where ml.listing_id = l.id) order by l.last_checked_at limit 50) x;
  elsif p_action = 'reject' then
    if v.status not in ('proposed', 'testing', 'tested', 'failed') then raise exception 'no_change'; end if;
    update public.retailer_adapter_versions set status = 'rejected' where id = v.id;
    update public.monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'version rejected' where kind = 'adapter_test' and status = 'queued' and subject_id in (select id from public.adapter_tests where version_id = v.id);
    update public.review_tasks set status = 'resolved', resolved_by = auth.uid(), resolved_at = now(), resolution = 'Version rejected' where version_id = v.id and status in ('open', 'in_progress');
  else raise exception 'bad_input'; end if;
  perform private.audit('adapter.' || p_action, 'adapter_version', v.id::text, jsonb_build_object('status', v.status, 'replaced', old), jsonb_build_object('retailer_id', v.retailer_id, 'revision', v.revision, 'queued', n), why);
  return n;
end $$;
create function public.admin_rollback_adapter(p_retailer uuid, p_reason text) returns int language plpgsql security definer set search_path = '' as $$
declare why text; cur public.retailer_adapter_versions; prev public.retailer_adapter_versions;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  perform 1 from public.retailer_adapters where retailer_id = p_retailer for update;
  select * into cur from public.retailer_adapter_versions where retailer_id = p_retailer and status = 'active'; if cur.id is null then raise exception 'no_change'; end if;
  -- The version in use just before this one. Without one, the built-in rules are used alone.
  select * into prev from public.retailer_adapter_versions where retailer_id = p_retailer and status = 'retired' and approved_at < cur.approved_at order by approved_at desc limit 1;
  update public.retailer_adapter_versions set status = 'retired', retired_at = now() where id = cur.id;
  if prev.id is not null then update public.retailer_adapter_versions set status = 'active', retired_at = null where id = prev.id; end if;
  update public.retailer_adapters set active_version_id = prev.id, health = 'unknown', health_reason = null where retailer_id = p_retailer;
  perform private.audit('adapter.rollback', 'retailer', p_retailer::text, jsonb_build_object('revision', cur.revision), jsonb_build_object('revision', prev.revision), why);
  return coalesce(prev.revision, 0);
end $$;

create function public.admin_save_profile(p_code text, p_minutes int, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o int;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select minutes into o from public.monitoring_profiles where code = p_code for update; if o is null then raise exception 'not_found'; end if;
  if p_minutes is null or p_minutes not between 60 and 10080 then raise exception 'bad_input'; end if; if o = p_minutes then raise exception 'no_change'; end if;
  update public.monitoring_profiles set minutes = p_minutes, updated_at = now() where code = p_code;
  perform private.audit('schedule.profile', 'monitoring_profile', p_code, jsonb_build_object('minutes', o), jsonb_build_object('minutes', p_minutes), why);
end $$;
create function public.admin_save_promotion(p_id uuid, p_name text, p_retailer uuid, p_starts timestamptz, p_ends timestamptz, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.retailer_promotions; n public.retailer_promotions;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_id is null then insert into public.retailer_promotions (name, retailer_id, starts_at, ends_at, created_by) values (trim(p_name), p_retailer, p_starts, p_ends, auth.uid()) returning * into n;
  else
    -- Without a name, the period is removed.
    select * into o from public.retailer_promotions where id = p_id for update; if o.id is null then raise exception 'not_found'; end if;
    if p_name is null then delete from public.retailer_promotions where id = p_id; else update public.retailer_promotions set name = trim(p_name), retailer_id = p_retailer, starts_at = p_starts, ends_at = p_ends where id = p_id returning * into n; end if;
  end if;
  perform private.audit('schedule.promotion', 'promotion', coalesce(n.id, o.id)::text, case when o.id is not null then to_jsonb(o) end, case when n.id is not null then to_jsonb(n) end, why);
exception when check_violation or not_null_violation or foreign_key_violation then raise exception 'bad_input';
end $$;
create function public.admin_browser_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_key is null or p_key not in ('daily_browser_minutes', 'operator_session_minutes', 'operator_idle_minutes', 'hosting_cost_usd_month', 'auto_discovery') then raise exception 'setting_locked'; end if;
  if p_key = 'auto_discovery' then if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,5}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'daily_browser_minutes' and n not between 10 and 2880 or p_key = 'operator_session_minutes' and n not between 2 and 60 or p_key = 'operator_idle_minutes' and n not between 1 and 30 or p_key = 'hosting_cost_usd_month' and n > 10000 then raise exception 'bad_input'; end if;
  end if;
  select value into o from public.system_settings where key = p_key for update; if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;

-- What a visit to each store showed on 22 December 2026 --------------------------------------------------------------------
-- One plain request each, under our own name. A store that asks for a human check has said no, so checks stay off
-- until the store agrees or a person reviews it. Nothing here tries to pass such a check.
update public.retailer_access_policies ap set access = 'restricted', review_note = x.note from (values
  ('The Good Guys', 'On 22 December 2026 the store answered our first request with a check that only a person can pass. Checks are off until the store agrees to them.'),
  ('Bing Lee', 'On 22 December 2026 the store refused our first request and asked for a human check. Checks are off until the store agrees to them.'),
  ('Harvey Norman', 'On 22 December 2026 the store published its rules, then asked for a human check on the next request. Checks are off until the store agrees to them.')) x(name, note), public.retailers r
  where r.id = ap.retailer_id and r.name = x.name and r.is_curated and ap.access = 'unreviewed';
update public.retailers set known_issues = 'Product pages have to be opened in a browser. Six pages gave a confirmed price on 22 December 2026. Its data can say sold out while the page still sells the product, so stock is then shown as unknown. The store''s terms still need a person to review them' where name = 'Appliances Online' and is_curated and known_issues = 'Not yet checked against the live site';
update public.retailers r set known_issues = 'The store refused our reader on 22 December 2026, so its pages are not checked' from public.retailer_access_policies ap where ap.retailer_id = r.id and r.is_curated and r.name in ('The Good Guys', 'Bing Lee', 'Harvey Norman') and r.known_issues = 'Not yet checked against the live site';
select private.raise_task('restricted_access', 'store:' || r.id, r.id, null, null, null, r.homepage, 'challenge', jsonb_build_object('note', ap.review_note)) from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id where r.is_curated and ap.access = 'restricted';

revoke execute on function private.browser_ms_today(), private.may_visit(uuid), private.on_store(uuid, text), private.raise_task(text, text, uuid, uuid, uuid, text, text, text, jsonb), private.add_version(uuid, text, jsonb, text[], text, uuid), private.queue_tests(uuid, text[]), private.settle_version(uuid), private.recover_browser(), private.browser_maintenance(), private.store_support(uuid), private.queue_human_price(uuid, int, text, text) from public, anon, authenticated;
grant execute on all functions in schema private to service_role;
do $$ declare f text; begin
  foreach f in array array['admin_browser_overview(int)', 'admin_store_intelligence(uuid)', 'admin_review_tasks(text, text, uuid, int)', 'admin_browser_session(uuid)', 'admin_shot(text, uuid)', 'admin_browser_diagnostics(uuid, int)', 'admin_schedule_summary()', 'admin_review_task(uuid, text, text)', 'admin_open_browser(uuid, text, uuid, uuid, text)',
    'admin_browser_action(uuid, text, int, int)', 'admin_record_price(uuid, int, text, text)', 'admin_confirm_page(uuid, int, boolean, boolean, text)', 'admin_start_discovery(text, text, text)', 'admin_adapter_version(uuid, text, text[], text)', 'admin_rollback_adapter(uuid, text)', 'admin_save_profile(text, int, text)', 'admin_save_promotion(uuid, text, uuid, timestamptz, timestamptz, text)', 'admin_browser_setting(text, jsonb, text)'] loop
    execute format('revoke execute on function public.%s from public, anon', f); execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
notify pgrst, 'reload schema';
