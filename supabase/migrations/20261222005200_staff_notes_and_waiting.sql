-- Customers can read the prices of pages they follow, but not who on our staff entered or checked one, nor their notes.
-- The table's other columns stay readable. A new column is private until it is granted here or later.
do $$ declare cols text; begin
  select string_agg(quote_ident(attname), ', ' order by attnum) into cols from pg_attribute where attrelid = 'public.price_observations'::regclass and attnum > 0 and not attisdropped and attname not in ('reviewed_by', 'provenance');
  revoke select on public.price_observations from authenticated, anon;
  execute format('grant select (%s) on public.price_observations to authenticated', cols);
end $$;

-- The reason a member of staff gave was also copied into the reading's notes. It is kept in provenance only.
update public.price_observations set signals = jsonb_set(signals, '{notes}', '["a person entered this price"]') where method = 'human' and signals -> 'notes' is not null;

/* Whether anything is opening pages right now, so that a waiting link is never described as being opened when it isn't. */
create function public.checks_running() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes');
$$;

/* What we already know about a store before anything is opened, so a store that is switched off is named at once. */
create function public.store_check(p_url text) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r record;
begin
  select rt.id, rt.name, private.may_check(ap.access) and coalesce(ra.enabled, true) as open into r
    from public.retailers rt join public.retailer_access_policies ap on ap.retailer_id = rt.id left join public.retailer_adapters ra on ra.retailer_id = rt.id where private.on_store(rt.id, p_url) limit 1;
  if not found then return jsonb_build_object('open', private.may_check('unreviewed'), 'store', null); end if;
  -- A feed or a data provider can cover a store that nobody may visit.
  return jsonb_build_object('open', r.open or private.has_source(r.id), 'store', r.name);
end $$;

/* A link nobody could open for an hour is ended, so it never waits without an end. The customer can paste it again. */
create function public.close_waiting_links() returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if auth.uid() is null or public.checks_running() then return 0; end if;
  with ended as (update public.url_previews set status = 'failed', result = '{"reason":"worker_unavailable"}', finished_at = now() where user_id = auth.uid() and status = 'pending' and created_at < now() - interval '1 hour' returning id)
  update public.monitoring_jobs j set status = 'cancelled', finished_at = now(), last_error = 'no tracker was running' from ended where j.preview_id = ended.id and j.status = 'queued';
  get diagnostics n = row_count; return n;
end $$;

/* Takes a link off the customer's list of links that are waiting or couldn't be read. */
create function public.dismiss_link(p_preview uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.url_previews set status = 'rejected', finished_at = coalesce(finished_at, now()) where id = p_preview and user_id = auth.uid() and status in ('pending', 'failed');
  if not found then raise exception 'not_found'; end if;
  update public.monitoring_jobs set status = 'cancelled', finished_at = now() where preview_id = p_preview and status = 'queued';
end $$;

do $$ declare f text; begin
  foreach f in array array['public.checks_running()', 'public.store_check(text)', 'public.close_waiting_links()', 'public.dismiss_link(uuid)'] loop execute format('revoke execute on function %s from public, anon', f); execute format('grant execute on function %s to authenticated', f); end loop;
end $$;
notify pgrst, 'reload schema';
