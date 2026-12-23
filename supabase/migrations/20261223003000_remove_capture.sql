-- Customer capture is gone: the extension, its pages and the admin section. Our own checks of stores that allow them are untouched.
-- What was already recorded stays until its owner decides: captured prices, the record of each capture and the reading rules.
-- So the rules that keep a captured price private, put it in a data download and delete it with its account stay too, and
-- so does the daily clean-up: page copies after capture_page_days, capture records after capture_log_days, prices 90 days
-- after their product was removed.

-- Nothing new can be captured. The last three exist only where the file for capture without a click was run.
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname, p.proname) in (
    ('public', 'capture_info'), ('public', 'assisted_start'), ('public', 'capture_submit'), ('public', 'capture_confirm'), ('public', 'assisted_to_automatic'), ('public', 'captures_running'),
    ('public', 'admin_captures'), ('public', 'admin_store_captures'), ('public', 'admin_set_assisted'), ('public', 'admin_capture_profile'), ('public', 'admin_capture_endpoint'), ('public', 'admin_capture_setting'),
    ('private', 'capture_status'), ('private', 'eligibility'), ('private', 'needs_capture'), ('private', 'own_listing'), ('private', 'automatic'), ('private', 'assisted_on'), ('private', 'may_capture'), ('private', 'owned_key'), ('private', 'plain_variant'),
    ('public', 'capture_visited'), ('public', 'capture_products'), ('private', 'may_capture_on_visit')) loop
    execute format('drop function %s', f.sig);
  end loop;
end $$;
update public.captures set status = 'cancelled', finished_at = now() where status in ('received', 'processing');
/* A tracker from before this change still asks for captures. It is told that there are none, so it goes on with its checks. */
create or replace function private.claim_capture(lease_seconds int default 120) returns setof public.captures language sql security definer set search_path = '' as $$ select * from public.captures where false $$;

do $$ declare src text := replace(pg_get_functiondef('public.store_check(text)'::regprocedure), chr(13), ''); old text := ', ''assisted'', private.assisted_on(r.id)'; begin
  if strpos(src, old) = 0 then raise exception 'Unexpected version of store_check'; end if;
  execute replace(src, old, '');
end $$;
alter table public.retailer_access_policies drop column assisted;
delete from public.system_settings where key in ('capture_enabled', 'capture_refresh_hours');

/* A price that was captured is never checked again, so its product can't be tracked. */
create or replace function public.monitoring_state(l public.product_listings) returns text language sql stable security definer set search_path = '' as $$
  select case
    when l.owner_id is not null then 'unavailable'
    when not private.may_visit(l.retailer_id) and not (private.has_source(l.retailer_id) and (l.last_status = 'confirmed' or l.last_confirmed_at is null)) then 'unavailable'
    when l.last_status = 'blocked' then 'unavailable'
    when l.last_confirmed_at is null then 'pending'
    when l.last_status = 'product_unavailable' then 'gone'
    when l.last_status <> 'confirmed' then 'trouble'
    when l.next_check_at < now() - interval '30 minutes' then 'delayed' else 'active' end $$;
notify pgrst, 'reload schema';
