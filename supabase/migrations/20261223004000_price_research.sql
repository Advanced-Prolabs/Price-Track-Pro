-- Finds a price through a permitted search service when a store's page can't be read. The store is never opened for it.
-- Prices found this way go into the same history table as "probable" with the channel "search". They never count as
-- confirmed, never replace a price read at the store, and never enter the daily history or a store's record.

alter table public.monitoring_jobs drop constraint monitoring_jobs_kind_check;
alter table public.monitoring_jobs add constraint monitoring_jobs_kind_check check (kind in ('preview', 'monitor', 'recheck', 'discover', 'adapter_test', 'human', 'feed', 'diagnose', 'research'));
alter table public.price_observations drop constraint price_observations_channel_check;
alter table public.price_observations add constraint price_observations_channel_check check (channel in ('feed', 'page', 'public_data', 'browser', 'adapter', 'provider', 'human', 'assisted', 'search'));

-- The latest search for a page: how it ended, when, and the last price it found. Readable by whoever may read the page.
-- {"state": "FOUND", "at": time, "price": {"cents", "currency", "evidence", "confidence", "match", "at", "url", "query", ...}}
alter table public.product_listings add column research jsonb;

-- One row for each question sent to a search service. It is the audit record, the cache and the count against the free allowance.
create table public.search_requests (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid references public.product_listings on delete set null, job_id uuid,
  provider text not null, query text not null, site text not null,
  status text not null default 'sent' check (status in ('sent', 'ok', 'failed')), results int, error text, ms int,
  -- What came back, for the cache and for finding out why a price was or wasn't used. Emptied after a week.
  hits jsonb, requested_at timestamptz not null default now()
);
create index on public.search_requests (provider, query, site, requested_at desc);
create index on public.search_requests (listing_id, requested_at desc);
create index on public.search_requests (requested_at);
alter table public.search_requests enable row level security;
revoke all on public.search_requests from anon, authenticated; grant all on public.search_requests to service_role; grant select on public.search_requests to authenticated;
create policy admin_read on public.search_requests for select to authenticated using ((select private.has_permission('operations.read')));

insert into public.system_settings (key, value, description) values
  ('research_enabled', 'true', 'Look for a price through a search service when a store''s page can''t be read'),
  ('research_hours', '24', 'Hours before the same product is searched again by itself'),
  ('research_monthly_requests', '9000', 'Search requests in a calendar month, at most. Google''s free allowance is 10,000'),
  ('research_daily_runs', '6', 'Searches for one product in a day, at most, including those that customers ask for'),
  ('research_min_confidence', '60', 'Lowest confidence at which a price from a search is shown'),
  ('research_alert_confidence', '95', 'Lowest confidence at which a price from a search can send an alert')
on conflict (key) do nothing;

/* These settings have a function of their own, so that the general one stays as it is. */
create function public.admin_set_search_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  if not (private.has_permission('system.write') or private.has_permission('operations.write')) then raise exception 'forbidden' using errcode = '42501'; end if;
  why := private.reason(p_reason);
  select value into o from public.system_settings where key = p_key for update;
  if p_key is null or p_key not in ('elsewhere_enabled', 'research_enabled', 'research_hours', 'research_monthly_requests', 'research_daily_runs', 'research_min_confidence', 'research_alert_confidence') or o is null then raise exception 'setting_locked'; end if;
  if p_key in ('elsewhere_enabled', 'research_enabled') then
    if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,6}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'research_hours' and n not between 6 and 720 or p_key = 'research_daily_runs' and n not between 1 and 50 or p_key in ('research_min_confidence', 'research_alert_confidence') and n not between 60 and 100 then raise exception 'bad_input'; end if;
  end if;
  if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;
revoke execute on function public.admin_set_search_setting(text, jsonb, text) from public, anon; grant execute on function public.admin_set_search_setting(text, jsonb, text) to authenticated;

/* On when it is switched on and the tracker that runs now has a search service. Without one, nothing is promised to anybody. */
create function public.research_on() returns boolean language sql stable security definer set search_path = '' as $$
  select private.setting('research_enabled', 'true') = 'true' and private.setting('monitoring_enabled', 'true') = 'true'
    and exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes' and stats ->> 'search' is not null) $$;

/* Pages somebody follows whose price can't be read at the store now, and that weren't searched lately. A price read at the store in the last day is good enough. */
create function private.enqueue_research(max_rows int) returns int language plpgsql security definer set search_path = '' as $$
declare n int; every interval := make_interval(hours => (private.setting('research_hours', '24'))::text::int);
begin
  if not public.research_on() then return 0; end if;
  insert into public.monitoring_jobs (kind, listing_id, priority, max_attempts)
  select 'research', l.id, 40, 3 from public.product_listings l join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access <> 'disabled' join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled
  where (l.owner_id is not null or not private.may_visit(l.retailer_id) or l.last_status in ('blocked', 'extraction_failed'))
    and (l.owner_id is not null or l.last_confirmed_at is null or l.last_confirmed_at < now() - interval '1 day')
    and coalesce((l.research ->> 'at')::timestamptz, '-infinity') < now() - case when l.research ->> 'state' in ('GOOGLE_SEARCH_UNAVAILABLE', 'RESEARCH_FAILED') then least(every, interval '2 hours') else every end
    and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e where ml.listing_id = l.id and e.plan_id is not null)
    and not exists (select 1 from public.monitoring_jobs j where j.listing_id = l.id and j.status in ('queued', 'running'))
  order by l.research ->> 'at' nulls first limit max_rows
  on conflict do nothing;
  get diagnostics n = row_count; return n;
end $$;

/* "Research price again". It skips the cache, within the same limits. */
create function public.research_price(p_listing uuid) returns void language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if not private.watches_listing(p_listing) then raise exception 'not_found'; end if;
  if not public.research_on() then raise exception 'research_off'; end if;
  if not exists (select 1 from public.product_listings l join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access <> 'disabled' join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled where l.id = p_listing) then raise exception 'research_off'; end if;
  if (select count(distinct job_id) from public.search_requests where listing_id = p_listing and requested_at > now() - interval '1 day') >= (private.setting('research_daily_runs', '6'))::text::int then raise exception 'research_limit'; end if;
  perform private.hit_rate_limit('research:' || auth.uid(), 20, interval '1 hour');
  insert into public.monitoring_jobs (kind, listing_id, priority, max_attempts, payload) values ('research', p_listing, 1, 2, '{"manual": true}') on conflict do nothing;
  get diagnostics n = row_count; if n = 0 then raise exception 'research_busy'; end if;
end $$;

/* The states from before, with one more. searched: the store can't be read, and a search found an advertised price. */
alter function public.monitoring_state(public.product_listings) rename to direct_state;
alter function public.direct_state(public.product_listings) set schema private;
create function public.monitoring_state(l public.product_listings) returns text language sql stable security definer set search_path = '' as $$
  select case when s in ('unavailable', 'pending', 'trouble') and l.research -> 'price' ->> 'cents' is not null and (l.research -> 'price' ->> 'at')::timestamptz > greatest(now() - interval '14 days', l.last_confirmed_at) then 'searched' else s end
    from private.direct_state(l) s $$;

do $$ declare f record; src text; begin
  for f in select * from (values
    ('public.store_check(text)', '''open'', r.open or private.has_source(r.id)', '''open'', r.open or private.has_source(r.id) or public.research_on() and exists (select 1 from public.retailer_access_policies ap join public.retailer_adapters ra on ra.retailer_id = ap.retailer_id and ra.enabled where ap.retailer_id = r.id and ap.access <> ''disabled'')'),
    ('private.browser_maintenance()', E'\nbegin\n', E'\nbegin\n  update public.search_requests set hits = null where hits is not null and requested_at < now() - interval ''7 days'';\n  delete from public.search_requests where requested_at < now() - interval ''180 days'';\n  delete from public.monitoring_jobs where kind = ''research'' and status in (''succeeded'', ''cancelled'') and finished_at < now() - interval ''30 days'';\n')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), '');
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

revoke execute on function private.enqueue_research(int), private.direct_state(public.product_listings) from public, anon, authenticated; grant execute on function private.enqueue_research(int), private.direct_state(public.product_listings) to service_role;
revoke execute on function public.research_on(), public.research_price(uuid), public.monitoring_state(public.product_listings) from public, anon;
grant execute on function public.research_on(), public.research_price(uuid), public.monitoring_state(public.product_listings) to authenticated, service_role;
notify pgrst, 'reload schema';
