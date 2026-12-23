-- Any product link is tracked at once, and every page is checked about every five minutes.

-- Five minutes ------------------------------------------------------------------------------------------------------------
alter table public.retailer_access_policies drop constraint retailer_access_policies_min_interval_minutes_check, add constraint retailer_access_policies_min_interval_minutes_check check (min_interval_minutes >= 5), alter column min_interval_minutes set default 5;
alter table public.subscription_plans drop constraint subscription_plans_min_interval_minutes_check, add constraint subscription_plans_min_interval_minutes_check check (min_interval_minutes >= 5);
alter table public.monitored_products drop constraint monitored_products_interval_minutes_check, add constraint monitored_products_interval_minutes_check check (interval_minutes >= 5), alter column interval_minutes set default 5;
-- Only stores still on the old starting value move. A limit that somebody chose stays.
update public.retailer_access_policies set min_interval_minutes = 5 where min_interval_minutes = 720;
-- The owner's plan can't be edited, so its guard steps aside for this one change.
alter table public.subscription_plans disable trigger guard_owner_plan;
update public.subscription_plans set min_interval_minutes = 5 where min_interval_minutes > 5;
alter table public.subscription_plans enable trigger guard_owner_plan;
update public.monitored_products set interval_minutes = 5 where interval_minutes > 5;
update public.product_listings set next_check_at = now() where next_check_at > now() + interval '5 minutes' and last_status is distinct from 'blocked';
update public.system_settings set value = '5' where key = 'global_min_interval_minutes' and value = '15';
-- Two browsers running all day. The old limit would have been used up by about 20 pages.
update public.system_settings set value = '2880' where key = 'daily_browser_minutes' and value = '600';

-- These functions carry the old limit inside. Only that number changes, whichever version is installed.
do $$ declare f record; src text; begin
  for f in select * from (values
    ('public.admin_update_retailer(uuid,jsonb,text)', '(p ->> ''min_interval_minutes'')::int < 720 or ', ''),
    ('public.admin_set_setting(text,jsonb,text)', 'not between 15 and 10080', 'not between 5 and 10080'),
    ('private.apply_global_interval()', 'if m > 15 and', 'if m > 5 and'),
    ('public.confirm_preview(uuid,text,integer,uuid)', 'greatest(coalesce(p_interval, 1440), 15)', 'greatest(coalesce(p_interval, 5), 5)'),
    ('public.confirm_preview(uuid,text,integer,uuid)', 'interval ''1 hour''', 'interval ''5 minutes''')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), ''); -- A file pasted from Windows leaves its line endings in the function.
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

-- Tracking a link in one step ---------------------------------------------------------------------------------------------
-- `track` means: follow this page whatever the first look shows. `monitored_id` is the product it was added to.
alter table public.url_previews add column track boolean not null default false, add column monitored_id uuid references public.monitored_products on delete cascade;
create index on public.url_previews (monitored_id);

create function public.track_link(p_url text, p_variant text default '', p_monitored uuid default null) returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); pid uuid; p public.subscription_plans;
begin
  select sp.* into p from private.entitlement(uid) e join public.subscription_plans sp on sp.id = e.plan_id; if p.id is null then raise exception 'no_active_plan'; end if;
  if p_url is null or p_url !~* '^https?://[^/\s@]+\.[^/\s@]+' or char_length(p_url) > 2000 then raise exception 'bad_url'; end if;
  -- Said at once, not after a visit. The tables enforce both limits again when the product is added.
  if p_monitored is null then if (select count(*) from public.monitored_products where user_id = uid and status = 'active') >= p.max_products then raise exception 'limit_products'; end if;
  elsif not exists (select 1 from public.monitored_products where id = p_monitored and user_id = uid) then raise exception 'not_found';
  elsif (select count(*) from public.monitored_listings where monitored_product_id = p_monitored) >= p.max_listings_per_product then raise exception 'limit_listings'; end if;
  perform private.hit_rate_limit('preview:' || uid, 30, interval '1 hour');
  insert into public.url_previews (user_id, url, variant_key, track, monitored_id) values (uid, p_url, left(coalesce(p_variant, ''), 300), true, p_monitored) returning id into pid;
  insert into public.monitoring_jobs (kind, preview_id, priority, max_attempts) values ('preview', pid, 0, 2);
  return pid;
end $$;
revoke execute on function public.track_link(text, text, uuid) from public, anon; grant execute on function public.track_link(text, text, uuid) to authenticated;

/* The tracker calls this once it knows which page the link is. A page the customer already follows is not added twice. */
create function private.follow_link(p_preview uuid, p_listing uuid, p_name text) returns uuid language plpgsql security definer set search_path = '' as $$
declare v public.url_previews; l public.product_listings; m uuid;
begin
  select * into v from public.url_previews where id = p_preview for update; select * into l from public.product_listings where id = p_listing;
  if v.id is null or l.id is null or not v.track then raise exception 'not_found'; end if;
  m := v.monitored_id;
  if m is null then
    select mp.id into m from public.monitored_products mp join public.monitored_listings ml on ml.monitored_product_id = mp.id where mp.user_id = v.user_id and ml.listing_id = l.id order by mp.created_at limit 1;
    if m is null then insert into public.monitored_products (user_id, product_id, name, interval_minutes) values (v.user_id, l.product_id, left(coalesce(nullif(trim(p_name), ''), l.title, 'Product'), 200), 5) returning id into m; end if;
  end if;
  if not exists (select 1 from public.monitored_listings where monitored_product_id = m and listing_id = l.id) then insert into public.monitored_listings (monitored_product_id, listing_id, start_cents) values (m, l.id, l.current_cents); end if;
  -- Before this, nobody was waiting for the page, so its next check may be far away.
  update public.product_listings set next_check_at = least(coalesce(next_check_at, 'infinity'), now() + interval '5 minutes') where id = l.id and last_status is distinct from 'blocked';
  update public.url_previews set monitored_id = m where id = v.id;
  return m;
end $$;
revoke execute on function private.follow_link(uuid, uuid, text) from public, anon, authenticated; grant execute on function private.follow_link(uuid, uuid, text) to service_role;

-- Room for 288 checks a day of each page -------------------------------------------------------------------------------------
-- Finished checks are kept for two days. Prices, failures and diagnostics keep their own, longer times.
do $$ declare src text := replace(pg_get_functiondef('private.browser_maintenance()'::regprocedure), chr(13), ''); begin
  execute replace(src, E'\nbegin\n', E'\nbegin\n  delete from public.monitoring_jobs where kind in (''monitor'', ''recheck'') and status in (''succeeded'', ''cancelled'') and finished_at < now() - interval ''2 days'';\n');
  if strpos(pg_get_functiondef('private.browser_maintenance()'::regprocedure), '2 days') = 0 then raise exception 'Unexpected version of browser_maintenance'; end if;
end $$;

-- Links pasted before any tracker was running belong to the old way of adding a product, and nobody waits for them now.
update public.monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'pasted before price checks were running' where kind = 'preview' and status = 'queued';
update public.url_previews set status = 'failed', result = '{"reason":"timeout"}' where status = 'pending';
notify pgrst, 'reload schema';
