-- Several permitted ways to get a price: the store's own feed, data on its public pages, the browser, tested reading
-- rules, a product data company, and a person. Each is measured by itself, and the cheapest reliable one is used.

-- Sources ------------------------------------------------------------------------------------------------------------------
create table public.retailer_sources (
  retailer_id uuid not null references public.retailers on delete cascade,
  method text not null check (method in ('feed', 'page', 'public_data', 'browser', 'adapter', 'provider', 'human')),
  enabled boolean not null default true,
  -- What the source needs, such as the shop system behind public product data. Never a password or a cookie.
  detail jsonb not null default '{}',
  last_tried_at timestamptz, last_ok_at timestamptz, last_reason text,
  -- The last time it gave the same price as the browser, and the last time it did not.
  agreed_at timestamptz, disagreed_at timestamptz,
  primary key (retailer_id, method)
);
create table public.source_daily (
  retailer_id uuid not null references public.retailers on delete cascade, method text not null, day date not null,
  runs int not null default 0, ok int not null default 0, agreed int not null default 0, disagreed int not null default 0, total_ms bigint not null default 0, total_confidence bigint not null default 0, cost_cents numeric(12, 4) not null default 0,
  primary key (retailer_id, method, day)
);
create index on public.source_daily (day);

-- A feed or a data company, set up by an administrator who records why we may use it.
create table public.data_sources (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('feed', 'provider')), name text not null check (char_length(name) between 2 and 80),
  -- Empty means it covers several stores.
  retailer_id uuid references public.retailers on delete cascade,
  url text not null check (url ~ '^https://[^/\s@]+/' and char_length(url) <= 1000),
  format text not null default 'csv' check (format in ('csv', 'xml', 'json')), mapping jsonb not null default '{}' check (jsonb_typeof(mapping) = 'object' and pg_column_size(mapping) < 4000), currency text check (currency in ('AUD', 'NZD', 'USD')),
  -- The secret itself stays on the server. Only its name is kept here.
  secret_name text check (secret_name ~ '^[A-Z][A-Z0-9_]{2,39}$'), secret_header text not null default 'authorization' check (secret_header ~ '^[a-z0-9-]{2,40}$'),
  basis text not null check (char_length(trim(basis)) >= 10),
  enabled boolean not null default false,
  refresh_minutes int not null default 60 check (refresh_minutes between 5 and 1440), daily_limit int not null default 200 check (daily_limit between 1 and 100000), price_per_call_cents numeric(8, 4) not null default 0 check (price_per_call_cents >= 0),
  created_by uuid, created_at timestamptz not null default now(), last_run_at timestamptz, last_ok_at timestamptz, last_error text, items int not null default 0
);
create index on public.data_sources (retailer_id);
comment on column public.data_sources.basis is 'Why this source may be used, such as an accepted affiliate agreement. Required.';
create table public.source_items (
  source_id uuid not null references public.data_sources on delete cascade, key text not null,
  url_key text, gtin text, item jsonb not null, seen_at timestamptz not null default now(),
  primary key (source_id, key)
);
create index on public.source_items (url_key) where url_key is not null;
create index on public.source_items (gtin) where gtin is not null;

alter table public.price_observations add column channel text check (channel in ('feed', 'page', 'public_data', 'browser', 'adapter', 'provider', 'human')), add column provenance jsonb;
alter table public.retailer_access_policies
  add column recurring_source text not null default 'unknown' check (recurring_source in ('unknown', 'none', 'asked', 'available', 'connected')), add column recurring_note text, add column recurring_checked_at timestamptz;
alter table public.monitoring_jobs drop constraint monitoring_jobs_kind_check;
alter table public.monitoring_jobs add constraint monitoring_jobs_kind_check check (kind in ('preview', 'monitor', 'recheck', 'discover', 'adapter_test', 'human', 'feed'));

-- Failures and what was done about them ----------------------------------------------------------------------------------------
create table public.failure_events (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade, listing_id uuid references public.product_listings on delete cascade,
  category text not null check (category in ('navigation_failure', 'network_timeout', 'rendering_failure', 'missing_data', 'selector_changed', 'product_unavailable', 'wrong_variant', 'price_ambiguity', 'currency_ambiguity', 'consent_required', 'authentication_required', 'captcha', 'automation_refused', 'policy_restricted', 'rate_limited', 'temporary_outage')),
  reason text, method text, action text not null, times int not null default 1,
  outcome text not null default 'open' check (outcome in ('open', 'recovered', 'stopped', 'replaced')), recovered_by text,
  first_at timestamptz not null default now(), last_at timestamptz not null default now(), ended_at timestamptz
);
create unique index one_open_failure on public.failure_events (listing_id, category) where outcome = 'open';
create index on public.failure_events (retailer_id, last_at desc);
create index on public.failure_events (last_at desc);

do $$ declare t text; begin
  foreach t in array array['retailer_sources', 'source_daily', 'data_sources', 'source_items', 'failure_events'] loop
    execute format('alter table public.%I enable row level security', t); execute format('revoke all on public.%I from anon, authenticated', t); execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

-- Working functions ----------------------------------------------------------------------------------------------------------
/* A feed or provider that may be used for this store. The store's off switch stops these too. */
create function private.has_source(p_retailer uuid, p_kind text default null) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.retailer_access_policies ap join public.retailer_adapters ra using (retailer_id) where ap.retailer_id = p_retailer and ap.access <> 'disabled' and ra.enabled)
    and exists (select 1 from public.data_sources d left join public.retailer_sources rs on rs.retailer_id = p_retailer and rs.method = d.kind where d.enabled and coalesce(rs.enabled, true) and (p_kind is null or d.kind = p_kind) and (d.retailer_id = p_retailer or d.retailer_id is null)) $$;
/* The product in a permitted feed that is this page: the same address, or the same barcode at the same store. */
create function private.feed_item(p_listing uuid) returns table (source_id uuid, name text, item jsonb, seen_at timestamptz) language sql stable security definer set search_path = '' as $$
  select d.id, d.name, i.item, i.seen_at from public.product_listings l join public.data_sources d on d.enabled and d.kind = 'feed' and (d.retailer_id = l.retailer_id or d.retailer_id is null)
    join public.source_items i on i.source_id = d.id and (i.url_key = l.url || case when l.variant_key = '' then '' else '#' || l.variant_key end or (d.retailer_id = l.retailer_id and i.gtin is not null and coalesce(l.identity -> 'gtins', '[]') ? i.gtin))
  where l.id = p_listing and private.has_source(l.retailer_id, 'feed') and i.seen_at > now() - greatest(make_interval(mins => d.refresh_minutes * 3), interval '6 hours')
  order by (i.url_key = l.url || case when l.variant_key = '' then '' else '#' || l.variant_key end) desc nulls last, i.seen_at desc limit 1 $$;

/*
  active: a price was confirmed and checks run. pending: no price has been confirmed yet. unavailable: the store does not
  allow checks and nothing else covers it. trouble: there is an earlier price, but the latest checks failed.
  gone: the store no longer offers it. delayed: a check should have run by now and has not.
*/
create function public.monitoring_state(l public.product_listings) returns text language sql stable security definer set search_path = '' as $$
  select case
    when not private.may_visit(l.retailer_id) and not (private.has_source(l.retailer_id) and (l.last_status = 'confirmed' or l.last_confirmed_at is null)) then 'unavailable'
    when l.last_status = 'blocked' then 'unavailable'
    when l.last_confirmed_at is null then 'pending'
    when l.last_status = 'product_unavailable' then 'gone'
    when l.last_status <> 'confirmed' then 'trouble'
    when l.next_check_at < now() - interval '30 minutes' then 'delayed' else 'active' end $$;
revoke execute on function public.monitoring_state(public.product_listings) from public, anon; grant execute on function public.monitoring_state(public.product_listings) to authenticated, service_role;

/* The same product at stores that can be read, for a page that can't. Only confirmed prices from the last two days are offered. */
create function public.alternatives(p_monitored uuid) returns table (listing_id uuid, retailer text, title text, url text, current_cents int, last_confirmed_at timestamptz, certain boolean) language sql stable security definer set search_path = '' as $$
  with mine as (select m.id, m.name, m.product_id from public.monitored_products m where m.id = p_monitored and m.user_id = auth.uid()),
    pages as (select l.* from mine join public.monitored_listings ml on ml.monitored_product_id = mine.id join public.product_listings l on l.id = ml.listing_id),
    products as (select product_id from pages where product_id is not null union select product_id from mine where product_id is not null)
  select x.id, x.retailer, x.title, x.url, x.current_cents, x.last_confirmed_at, x.certain from (
    select distinct on (l.retailer_id) l.id, r.name as retailer, l.title, l.url, l.current_cents, l.last_confirmed_at, l.product_id in (select product_id from products) as certain, extensions.similarity(l.title, (select name from mine)) as sim
    from public.product_listings l join public.retailers r on r.id = l.retailer_id join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.allow_shared_history
    where exists (select 1 from mine) and l.last_status = 'confirmed' and l.currency = 'AUD' and l.last_confirmed_at > now() - interval '2 days' and l.id not in (select id from pages) and l.retailer_id not in (select retailer_id from pages) and private.may_visit(l.retailer_id)
      and (l.product_id in (select product_id from products) or extensions.similarity(l.title, (select name from mine)) > 0.6)
    order by l.retailer_id, 7 desc, 8 desc) x order by x.certain desc, x.current_cents limit 5 $$;
revoke execute on function public.alternatives(uuid) from public, anon; grant execute on function public.alternatives(uuid) to authenticated;

/* As before, and a page at a store we may not visit is also due when a feed or provider covers it. Such a check never opens the store. */
create or replace function private.enqueue_due_checks(max_rows int) returns int language plpgsql security definer set search_path = '' as $$
declare n int; spent boolean;
begin
  if private.setting('monitoring_enabled', 'true') <> 'true' then return 0; end if;
  spent := private.browser_ms_today() >= (private.setting('daily_browser_minutes', '600'))::text::bigint * 60000;
  with stores as materialized (
    select ap.retailer_id, private.may_visit(ap.retailer_id) as visit, private.has_source(ap.retailer_id) as other from public.retailer_access_policies ap),
  due as (
    select l.id, case when s.visit then l.retailer_id end as retailer_id, w.watchers, w.priority_plan, l.last_status, mp.priority as boost from public.product_listings l join public.monitoring_profiles mp on mp.code = l.check_profile
    join stores s on s.retailer_id = l.retailer_id and (s.visit or s.other) join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and (s.other or not spent or ra.prefer_browser_until is null or ra.prefer_browser_until < now())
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
  insert into public.monitoring_jobs (kind, subject_id, priority, max_attempts) select 'feed', d.id, 30, 3 from public.data_sources d
    where d.enabled and d.kind = 'feed' and (d.last_run_at is null or d.last_run_at < now() - make_interval(mins => d.refresh_minutes)) and not exists (select 1 from public.monitoring_jobs j where j.subject_id = d.id and j.status in ('queued', 'running'));
  return n;
end $$;

/* Tells everyone who runs the service, once a day for each store. */
create function private.tell_admins(p_key text, p_title text, p_body text, p_link text) returns void language sql security definer set search_path = '' as $$
  select private.notify(u.user_id, 'service', p_title, p_body, p_link, p_key || ':' || (now() at time zone 'Australia/Sydney')::date || ':' || u.user_id, 'admin_notice', '{}', '{}')
    from (select distinct ur.user_id from public.user_roles ur join public.role_permissions rp on rp.role_code = ur.role_code where rp.permission_code = 'operations.write') u join public.profiles p on p.id = u.user_id $$;

/* works, unreliable, refuses, needs_person, untested or off. Taken from real readings only. */
create function private.compatibility(p_retailer uuid) returns text language sql stable security definer set search_path = '' as $$
  with f as (select ap.access, ap.blocked_until, ra.enabled, private.may_visit(p_retailer) as visit, private.has_source(p_retailer) as other from public.retailer_access_policies ap join public.retailer_adapters ra using (retailer_id) where ap.retailer_id = p_retailer),
    d as (select coalesce(sum(runs), 0) as runs, coalesce(sum(confirmed), 0) as ok from public.adapter_health_daily where retailer_id = p_retailer and day > (now() at time zone 'Australia/Sydney')::date - 7),
    c as (select count(*) filter (where last_status = 'confirmed' and last_confirmed_at > now() - interval '1 day') as good from public.product_listings where retailer_id = p_retailer)
  select case when f.access = 'disabled' or not f.enabled then 'off' when not f.visit and not (f.other and c.good > 0) then 'refuses' when d.runs = 0 then 'untested'
    when d.ok = 0 and exists (select 1 from public.review_tasks t where t.retailer_id = p_retailer and t.status in ('open', 'in_progress') and t.kind not in ('adapter_update')) then 'needs_person'
    when d.ok >= 0.8 * d.runs then 'works' else 'unreliable' end from f, d, c $$;

-- Administration -------------------------------------------------------------------------------------------------------------
create function public.admin_compatibility(p_id uuid default null) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare today date := (now() at time zone 'Australia/Sydney')::date;
begin
  perform private.require('operations.read');
  return (with pages as (select l.retailer_id, l.id, l.title, l.url, l.product_id, l.current_cents, l.last_confirmed_at, l.last_checked_at, l.last_reason, l.next_check_at, public.monitoring_state(l) as state from public.product_listings l where (p_id is null or l.retailer_id = p_id)
      and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' where ml.listing_id = l.id)),
    stores as (select r.id, r.name, (select min(domain) from public.retailer_domains where retailer_id = r.id) as domain, private.compatibility(r.id) as status, ap.access, ap.review_note, ap.reviewed_at, ap.blocked_until, ap.min_delay_seconds, ap.allow_browser, ap.recurring_source, ap.recurring_note, ap.recurring_checked_at, ra.enabled, ra.adapter_id, coalesce('rules ' || v.revision, ra.version) as adapter_version, ra.last_success_at, ra.last_failure_at, ra.last_failure_reason,
        private.may_visit(r.id) as may_visit, private.has_source(r.id) as has_source,
        (select count(*) from public.review_tasks t where t.retailer_id = r.id and t.status in ('open', 'in_progress')) as tasks,
        (select coalesce(jsonb_object_agg(state, n), '{}') from (select state, count(*) as n from pages where retailer_id = r.id group by state) x) as pages,
        (select to_jsonb(x) from (select f.category, f.reason, f.last_at from public.failure_events f where f.retailer_id = r.id and f.category in ('captcha', 'automation_refused', 'policy_restricted', 'authentication_required', 'rate_limited') order by f.last_at desc limit 1) x) as restriction,
        (select o.channel from public.price_observations o where o.retailer_id = r.id and o.status = 'confirmed' and o.channel is not null order by o.observed_at desc limit 1) as using,
        (select coalesce(jsonb_agg(to_jsonb(x) order by x.method), '[]') from (select rs.method, rs.enabled, rs.detail, rs.last_tried_at, rs.last_ok_at, rs.last_reason, rs.agreed_at, rs.disagreed_at, coalesce(sum(sd.runs), 0) as runs, coalesce(sum(sd.ok), 0) as ok, round(sum(sd.total_ms) / nullif(sum(sd.runs), 0)) as avg_ms, round(sum(sd.total_confidence) / nullif(sum(sd.ok), 0)) as confidence, coalesce(sum(sd.cost_cents), 0) as cost_cents, coalesce(sum(sd.agreed), 0) as agreed, coalesce(sum(sd.disagreed), 0) as disagreed
          from public.retailer_sources rs left join public.source_daily sd on sd.retailer_id = rs.retailer_id and sd.method = rs.method and sd.day > today - 30 where rs.retailer_id = r.id group by rs.retailer_id, rs.method) x) as sources
      from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id join public.retailer_adapters ra on ra.retailer_id = r.id left join public.retailer_adapter_versions v on v.id = ra.active_version_id where p_id is null or r.id = p_id order by r.name limit 500)
    select jsonb_build_object('stores', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from stores s),
      'products', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select p.*, r.name as retailer from pages p join public.retailers r on r.id = p.retailer_id where p_id is not null or p.state <> 'active' order by p.state = 'active', p.last_checked_at desc nulls last limit 200) x),
      'states', (select coalesce(jsonb_object_agg(state, n), '{}') from (select state, count(*) as n from pages group by state) x),
      'failures', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select f.category, sum(f.times) as times, count(*) filter (where f.outcome = 'recovered') as recovered, count(*) filter (where f.outcome = 'open') as open, count(*) filter (where f.outcome = 'stopped') as stopped, max(f.last_at) as last_at from public.failure_events f where f.last_at > now() - interval '30 days' and (p_id is null or f.retailer_id = p_id) group by f.category order by 2 desc) x),
      'recent', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select f.*, r.name as retailer, l.title from public.failure_events f join public.retailers r on r.id = f.retailer_id left join public.product_listings l on l.id = f.listing_id where p_id is null or f.retailer_id = p_id order by f.last_at desc limit 40) x),
      'data_sources', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select d.*, r.name as retailer from public.data_sources d left join public.retailers r on r.id = d.retailer_id where p_id is null or d.retailer_id = p_id or d.retailer_id is null order by d.created_at) x)));
end $$;

/* The off switch. Waiting checks are cancelled at once, and an open browser window at this store is closed. */
create function public.admin_store_switch(p_id uuid, p_on boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; was boolean;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select enabled into was from public.retailer_adapters where retailer_id = p_id for update; if was is null then raise exception 'not_found'; end if; if was = p_on then raise exception 'no_change'; end if;
  update public.retailer_adapters set enabled = p_on where retailer_id = p_id;
  if not p_on then
    update public.monitoring_jobs j set status = 'cancelled', finished_at = now(), last_error = 'retailer switched off' where status = 'queued' and (retailer_id = p_id or listing_id in (select id from public.product_listings where retailer_id = p_id)) and kind <> 'human';
    insert into public.browser_session_actions (session_id, kind, created_by) select id, 'close', auth.uid() from public.browser_sessions where retailer_id = p_id and status = 'open';
    update public.browser_sessions set status = 'closed', end_reason = 'store_closed', ended_at = now() where retailer_id = p_id and status = 'requested';
  else update public.product_listings set next_check_at = now() where retailer_id = p_id and next_check_at is not null; end if;
  perform private.audit('retailer.switch', 'retailer', p_id::text, jsonb_build_object('on', was), jsonb_build_object('on', p_on), why);
end $$;
create function public.admin_set_source(p_retailer uuid, p_method text, p_on boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if not exists (select 1 from public.retailers where id = p_retailer) then raise exception 'not_found'; end if;
  insert into public.retailer_sources (retailer_id, method, enabled) values (p_retailer, p_method, p_on) on conflict (retailer_id, method) do update set enabled = excluded.enabled;
  perform private.audit('source.switch', 'retailer', p_retailer::text, null, jsonb_build_object('method', p_method, 'on', p_on), why);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

create function public.admin_save_data_source(p_id uuid, p jsonb, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; was jsonb; id_ uuid; d public.data_sources;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_id is not null then select * into d from public.data_sources where id = p_id for update; if d.id is null then raise exception 'not_found'; end if; was := to_jsonb(d) - 'mapping'; end if;
  if char_length(trim(coalesce(p ->> 'basis', d.basis, ''))) < 10 then raise exception 'basis_required'; end if;
  insert into public.data_sources as t (id, kind, name, retailer_id, url, format, mapping, currency, secret_name, secret_header, basis, enabled, refresh_minutes, daily_limit, price_per_call_cents, created_by)
    values (coalesce(p_id, gen_random_uuid()), coalesce(p ->> 'kind', d.kind), trim(coalesce(p ->> 'name', d.name)), case when p ? 'retailer_id' then nullif(p ->> 'retailer_id', '')::uuid else d.retailer_id end, trim(coalesce(p ->> 'url', d.url)), coalesce(p ->> 'format', d.format, 'csv'), coalesce(p -> 'mapping', d.mapping, '{}'), nullif(coalesce(p ->> 'currency', d.currency), ''),
      nullif(coalesce(p ->> 'secret_name', d.secret_name), ''), coalesce(nullif(p ->> 'secret_header', ''), d.secret_header, 'authorization'), trim(coalesce(p ->> 'basis', d.basis)), coalesce((p ->> 'enabled')::boolean, d.enabled, false), coalesce((p ->> 'refresh_minutes')::int, d.refresh_minutes, 60), coalesce((p ->> 'daily_limit')::int, d.daily_limit, 200), coalesce((p ->> 'price_per_call_cents')::numeric, d.price_per_call_cents, 0), auth.uid())
    on conflict (id) do update set name = excluded.name, retailer_id = excluded.retailer_id, url = excluded.url, format = excluded.format, mapping = excluded.mapping, currency = excluded.currency, secret_name = excluded.secret_name, secret_header = excluded.secret_header, basis = excluded.basis, enabled = excluded.enabled,
      refresh_minutes = excluded.refresh_minutes, daily_limit = excluded.daily_limit, price_per_call_cents = excluded.price_per_call_cents, last_run_at = case when excluded.url = t.url then t.last_run_at end, last_error = null
    returning id into id_;
  if (p ->> 'retailer_id') <> '' and (p ->> 'enabled')::boolean then update public.retailer_access_policies set recurring_source = 'connected', recurring_checked_at = now() where retailer_id = (p ->> 'retailer_id')::uuid; end if;
  perform private.audit('data_source.save', 'data_source', id_::text, was, p - 'mapping', why); return id_;
exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range or foreign_key_violation then raise exception 'bad_input';
end $$;

/* A price a person saw, with where and when they saw it. Looking at a store by hand never switches automatic visits back on. */
create function public.admin_record_observation(p_listing uuid, p_cents int, p_stock text, p_seen_at timestamptz, p_via text, p_reference text, p_same_product boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; seen timestamptz := coalesce(p_seen_at, now());
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_via is null or p_via not in ('store_website', 'store_visit', 'phone', 'store_email', 'price_list', 'account_manager') or char_length(coalesce(p_reference, '')) > 500 then raise exception 'bad_input'; end if;
  if p_same_product is not true then raise exception 'confirm_product'; end if;
  if seen > now() + interval '5 minutes' or seen < now() - interval '2 days' then raise exception 'bad_time'; end if;
  perform private.queue_human_price(p_listing, p_cents, p_stock, why);
  update public.monitoring_jobs set payload = payload || jsonb_build_object('seen_at', least(seen, now()), 'via', p_via, 'reference', nullif(trim(p_reference), '')) where listing_id = p_listing and kind = 'human' and status = 'queued';
  perform private.audit('price.record', 'listing', p_listing::text, (select jsonb_build_object('cents', current_cents) from public.product_listings where id = p_listing), jsonb_build_object('cents', p_cents, 'stock', p_stock, 'seen_at', seen, 'via', p_via, 'reference', p_reference), why);
end $$;
/* What a person found out about a regular, permitted source for this store. */
create function public.admin_record_access(p_retailer uuid, p_recurring text, p_note text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; was text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select recurring_source into was from public.retailer_access_policies where retailer_id = p_retailer for update; if was is null then raise exception 'not_found'; end if;
  update public.retailer_access_policies set recurring_source = p_recurring, recurring_note = nullif(left(trim(p_note), 1000), ''), recurring_checked_at = now() where retailer_id = p_retailer;
  perform private.audit('retailer.source_check', 'retailer', p_retailer::text, jsonb_build_object('recurring_source', was), jsonb_build_object('recurring_source', p_recurring, 'note', p_note), why);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

do $$ declare src text := replace(pg_get_functiondef('private.browser_maintenance()'::regprocedure), chr(13), ''); begin
  execute replace(src, E'\nbegin\n', E'\nbegin\n  delete from public.failure_events where last_at < now() - interval ''90 days'';\n  delete from public.source_daily where day < current_date - 400;\n  delete from public.source_items where seen_at < now() - interval ''7 days'';\n');
  if strpos(pg_get_functiondef('private.browser_maintenance()'::regprocedure), 'failure_events') = 0 then raise exception 'Unexpected version of browser_maintenance'; end if;
end $$;

do $$ declare f text; begin
  foreach f in array array['private.has_source(uuid, text)', 'private.feed_item(uuid)', 'private.tell_admins(text, text, text, text)', 'private.compatibility(uuid)'] loop execute format('revoke execute on function %s from public, anon, authenticated', f); execute format('grant execute on function %s to service_role', f); end loop;
  foreach f in array array['public.admin_compatibility(uuid)', 'public.admin_store_switch(uuid, boolean, text)', 'public.admin_set_source(uuid, text, boolean, text)', 'public.admin_save_data_source(uuid, jsonb, text)', 'public.admin_record_observation(uuid, int, text, timestamptz, text, text, boolean, text)', 'public.admin_record_access(uuid, text, text, text)'] loop execute format('revoke execute on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f); end loop;
end $$;
-- The Good Guys refused on the morning of 22 December 2026 and answered normally that night, both times to our own bot name.
-- It is open again like any store nobody has reviewed. A new refusal stops the visits by itself.
update public.retailer_access_policies ap set access = 'unreviewed', review_note = 'Refused one request on 22 December 2026, then answered a product page normally later that day. Visits stop by themselves if it refuses again. Its terms still need a person to review them.'
  from public.retailers r where r.id = ap.retailer_id and r.name = 'The Good Guys' and r.is_curated and ap.access = 'restricted' and ap.reviewed_by is null;
update public.retailers set known_issues = 'It has both refused and answered our reader, so checks may stop at times' where name = 'The Good Guys' and is_curated and known_issues = 'The store refused our reader on 22 December 2026, so its pages are not checked';
update public.review_tasks t set status = 'resolved', resolution = 'The store answered normally later the same day.', resolved_at = now() from public.retailers r where r.id = t.retailer_id and r.name = 'The Good Guys' and t.kind = 'restricted_access' and t.status in ('open', 'in_progress');
notify pgrst, 'reload schema';
