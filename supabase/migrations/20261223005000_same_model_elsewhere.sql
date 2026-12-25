-- When a store can't be read, the same exact model is looked for at stores that allow our checks, and followed there.
-- Those stores publish lists of their pages (sitemaps) for automated visitors. The refused store is never opened for this.

alter table public.monitoring_jobs drop constraint monitoring_jobs_kind_check;
alter table public.monitoring_jobs add constraint monitoring_jobs_kind_check check (kind in ('preview', 'monitor', 'recheck', 'discover', 'adapter_test', 'human', 'feed', 'diagnose', 'research', 'catalogue', 'same_model', 'elsewhere'));

-- The product addresses that a store publishes, and when its list was read.
create table public.store_catalogues (retailer_id uuid primary key references public.retailers on delete cascade, read_at timestamptz, next_at timestamptz not null default now(), pages int not null default 0, error text);
create table public.store_pages (retailer_id uuid not null references public.retailers on delete cascade, url text not null);
create index on public.store_pages (retailer_id);
-- One line for each page that was opened to see whether it is the same model.
create table public.same_model_pages (
  listing_id uuid not null references public.product_listings on delete cascade, url text not null, retailer_id uuid not null references public.retailers on delete cascade,
  other_id uuid references public.product_listings on delete cascade, result text not null check (result in ('queued', 'same', 'different', 'no_price')), checked_at timestamptz not null default now(), primary key (listing_id, url)
);
create index on public.same_model_pages (other_id); create index on public.same_model_pages (retailer_id);
-- A store that we added and the customer took away again isn't added a second time.
create table public.unwanted_stores (monitored_product_id uuid references public.monitored_products on delete cascade, retailer_id uuid references public.retailers on delete cascade, primary key (monitored_product_id, retailer_id));
create index on public.unwanted_stores (retailer_id);
do $$ declare t text; begin
  foreach t in array array['store_catalogues', 'store_pages', 'same_model_pages', 'unwanted_stores'] loop
    execute format('alter table public.%I enable row level security', t); execute format('revoke all on public.%I from anon, authenticated', t); execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
grant select on public.store_catalogues, public.same_model_pages to authenticated;
create policy admin_read on public.store_catalogues for select to authenticated using ((select private.has_permission('operations.read')));
create policy admin_read on public.same_model_pages for select to authenticated using ((select private.has_permission('operations.read')));

-- How the look elsewhere went: {"state": "LOOKING" | "FOUND" | "NOT_FOUND" | "NO_MODEL", "at", "model"}
alter table public.product_listings add column elsewhere jsonb;
-- True for a store that we added because another one can't be read.
alter table public.monitored_listings add column auto boolean not null default false;
grant select (auto) on public.monitored_listings to authenticated;

insert into public.system_settings (key, value, description) values ('elsewhere_enabled', 'true', 'When a store can''t be read, follow the same model at stores that allow our checks') on conflict (key) do nothing;
do $$ declare src text := replace(pg_get_functiondef('public.admin_set_setting(text,jsonb,text)'::regprocedure), chr(13), ''); begin
  if strpos(src, '''research_enabled'', ''research_hours''') = 0 or strpos(src, '''admin_requires_mfa'', ''research_enabled'') then') = 0 then raise exception 'Unexpected version of admin_set_setting'; end if;
  execute replace(replace(src, '''research_enabled'', ''research_hours''', '''elsewhere_enabled'', ''research_enabled'', ''research_hours'''), '''admin_requires_mfa'', ''research_enabled'') then', '''admin_requires_mfa'', ''research_enabled'', ''elsewhere_enabled'') then');
end $$;

create function private.elsewhere_on() returns boolean language sql stable security definer set search_path = '' as $$
  select private.setting('elsewhere_enabled', 'true') = 'true' and private.setting('monitoring_enabled', 'true') = 'true' $$;

/* Pages somebody follows at a store that refuses us, or that we may not visit. */
create function private.closed_pages() returns setof public.product_listings language sql stable security definer set search_path = '' as $$
  select l.* from public.product_listings l where (l.owner_id is not null or l.last_status = 'blocked' or not private.may_visit(l.retailer_id) and not private.has_source(l.retailer_id))
    and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e where ml.listing_id = l.id and e.plan_id is not null) $$;

/* Follows the same model at up to three other stores, the cheapest first, for everybody who follows a page that can't be read. Plan limits hold. */
create function private.follow_elsewhere() returns int language plpgsql security definer set search_path = '' as $$
declare f record; n int := 0; closed uuid[] := array(select id from private.closed_pages());
begin
  if not private.elsewhere_on() or cardinality(closed) = 0 then return 0; end if;
  for f in
    select m.id as monitored, o.id as other, o.retailer_id, o.current_cents from public.product_listings l
      join public.monitored_listings ml on ml.listing_id = l.id join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active'
      join public.product_listings o on o.retailer_id <> l.retailer_id and o.owner_id is null and (o.product_id = l.product_id or exists (select 1 from public.same_model_pages s where s.listing_id = l.id and s.other_id = o.id and s.result = 'same'))
      join public.retailer_access_policies ap on ap.retailer_id = o.retailer_id and ap.allow_shared_history
    where l.id = any (closed) and o.current_cents is not null and o.currency = 'AUD' and o.last_status = 'confirmed' and private.may_visit(o.retailer_id)
      and not exists (select 1 from public.unwanted_stores u where u.monitored_product_id = m.id and u.retailer_id = o.retailer_id)
    order by m.id, o.current_cents, o.id loop
    continue when exists (select 1 from public.monitored_listings x join public.product_listings p on p.id = x.listing_id where x.monitored_product_id = f.monitored and p.retailer_id = f.retailer_id)
      or (select count(*) from public.monitored_listings x where x.monitored_product_id = f.monitored and x.auto) >= 3;
    begin
      insert into public.monitored_listings (monitored_product_id, listing_id, start_cents, auto) values (f.monitored, f.other, f.current_cents, true); n := n + 1;
      update public.product_listings set next_check_at = least(coalesce(next_check_at, 'infinity'), now() + interval '5 minutes') where id = f.other;
    exception when raise_exception then if sqlerrm not in ('limit_listings', 'no_active_plan') then raise; end if;
    end;
  end loop;
  return n;
end $$;

create function private.remember_unwanted() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.monitored_products where id = old.monitored_product_id) then
    insert into public.unwanted_stores select old.monitored_product_id, retailer_id from public.product_listings where id = old.listing_id on conflict do nothing;
  end if; return null;
end $$;
create trigger remember_unwanted after delete on public.monitored_listings for each row when (old.auto) execute function private.remember_unwanted();

/* A refused store's page can be added, because the same model may be found elsewhere. */
do $$ declare src text := replace(pg_get_functiondef('public.store_check(text)'::regprocedure), chr(13), ''); old text := 'or public.research_on() and exists'; begin
  if strpos(src, old) = 0 then raise exception 'Unexpected version of store_check'; end if;
  execute replace(src, old, 'or (public.research_on() or private.elsewhere_on()) and exists');
end $$;
do $$ declare src text := replace(pg_get_functiondef('private.browser_maintenance()'::regprocedure), chr(13), ''); begin
  if strpos(src, E'\nbegin\n') = 0 then raise exception 'Unexpected version of browser_maintenance'; end if;
  execute replace(src, E'\nbegin\n', E'\nbegin\n  delete from public.monitoring_jobs where kind in (''catalogue'', ''same_model'') and status in (''succeeded'', ''cancelled'') and finished_at < now() - interval ''14 days'';\n');
end $$;

/* Queues one round of looking elsewhere, while somebody needs it and the tracker that runs now can do it. A finished round leaves no line behind. */
create function private.queue_elsewhere() returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.monitoring_jobs where kind = 'elsewhere' and (status in ('succeeded', 'cancelled') or finished_at < now() - interval '1 day');
  insert into public.monitoring_jobs (kind, priority, max_attempts) select 'elsewhere', 20, 1
    where private.elsewhere_on() and not exists (select 1 from public.monitoring_jobs where kind = 'elsewhere' and status in ('queued', 'running'))
      and exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes' and stats -> 'features' ? 'elsewhere')
      and exists (select 1 from private.closed_pages());
end $$;
/* The tracker already asks for due checks every half minute, so this work is queued at the same time. */
do $$ declare src text := replace(pg_get_functiondef('private.enqueue_due_checks(integer)'::regprocedure), chr(13), ''); begin
  if strpos(src, E'\n  return n;\nend') = 0 then raise exception 'Unexpected version of enqueue_due_checks'; end if;
  execute replace(src, E'\n  return n;\nend', E'\n  perform private.queue_elsewhere();\n  perform private.enqueue_research(20);\n  return n;\nend');
end $$;

revoke execute on function private.queue_elsewhere(), private.elsewhere_on(), private.closed_pages(), private.follow_elsewhere(), private.remember_unwanted() from public, anon, authenticated;
grant execute on function private.queue_elsewhere(), private.elsewhere_on(), private.closed_pages(), private.follow_elsewhere() to service_role;
notify pgrst, 'reload schema';
