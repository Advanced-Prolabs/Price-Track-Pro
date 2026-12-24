-- An outside supplier can send prices to us. Each has its own address and its own key, sees only the stores it was given, and
-- can be cut off alone. A price that arrives is one more entry in a feed, so it passes the same checks as any other price.
-- Nothing in this file opens a store.

create table public.price_suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 80),
  basis text not null check (char_length(trim(basis)) >= 10),
  -- Until it is live, everything it sends is checked and answered, and nothing is recorded.
  live boolean not null default false, closed_at timestamptz,
  created_by uuid, created_at timestamptz not null default now(), last_seen_at timestamptz, last_refused_at timestamptz, last_refused_why text
);
comment on column public.price_suppliers.basis is 'Why these prices may be used, such as a store''s permission or an agreement. Required.';
/* The key signs messages, so it has to be readable here. Only the functions below use it, and it is shown once. */
create table private.price_supplier_keys (supplier_id uuid primary key references public.price_suppliers on delete cascade, secret text not null, previous text, previous_until timestamptz);
create table public.supplier_events (
  supplier_id uuid not null references public.price_suppliers on delete cascade, event_id text not null,
  received_at timestamptz not null default now(), times int not null default 1, listing_id uuid references public.product_listings on delete set null,
  result text not null check (result in ('accepted', 'checked', 'noted', 'refused')), reason text, cents int, observed_at timestamptz, primary key (supplier_id, event_id)
);
create index on public.supplier_events (received_at desc);
create index on public.supplier_events (listing_id);
-- One feed for each store the supplier covers.
alter table public.data_sources add column supplier_id uuid references public.price_suppliers on delete cascade;
create unique index on public.data_sources (supplier_id, retailer_id) where supplier_id is not null;

alter table public.price_suppliers enable row level security; alter table private.price_supplier_keys enable row level security; alter table public.supplier_events enable row level security;
revoke all on public.price_suppliers, private.price_supplier_keys, public.supplier_events from anon, authenticated;
revoke all on private.price_supplier_keys from service_role;
grant all on public.price_suppliers, public.supplier_events to service_role;

-- Changes to what is there ------------------------------------------------------------------------------------------------------
do $$ declare f record; src text; begin
  for f in select * from (values
    -- What a supplier sent is not downloaded.
    ('private.enqueue_due_checks(integer)', 'where d.enabled and d.kind = ''feed'' and', 'where d.enabled and d.kind = ''feed'' and d.supplier_id is null and'),
    -- One message is one look at the store. Reading it again later would make an old price seem new.
    ('private.feed_item(uuid)', 'interval ''6 hours'')', 'interval ''6 hours'') and (d.supplier_id is null or not exists (select 1 from public.monitoring_jobs j where j.listing_id = l.id and j.status = ''succeeded'' and j.created_at > i.seen_at))'),
    ('private.browser_maintenance()', E'\nbegin\n', E'\nbegin\n  delete from public.supplier_events where received_at < now() - interval ''90 days'';\n'),
    -- A price that only a supplier can renew is late after a day without one. The first name exists where the price search is installed.
    (coalesce(to_regprocedure('private.direct_state(public.product_listings)'), 'public.monitoring_state(public.product_listings)'::regprocedure)::text, 'when l.next_check_at < now() - interval ''30 minutes'' then', 'when l.next_check_at < now() - interval ''30 minutes'' or l.last_confirmed_at < now() - interval ''1 day'' and not private.may_visit(l.retailer_id) then')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), '');
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

-- Messages from a supplier ------------------------------------------------------------------------------------------------------
/* Null when the signature is good, or why it isn't. The header is t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">. */
create function private.supplier_refusal(p_supplier uuid, p_signature text, p_body text) returns text language plpgsql security definer set search_path = '' as $$
declare k record; t bigint := substring(p_signature from '(?:^|,)\s*t=(\d{1,12})(?:,|$)')::bigint; given text := lower(substring(p_signature from '(?:^|,)\s*v1=([0-9a-fA-F]{64})\s*(?:,|$)')); why text;
begin
  select x.* into k from private.price_supplier_keys x join public.price_suppliers s on s.id = x.supplier_id and s.closed_at is null where s.id = p_supplier;
  if k.supplier_id is null then return 'unknown_connection'; end if;
  if t is null or given is null then why := 'signature_missing'; elsif abs(extract(epoch from now()) - t) > 300 then why := 'clock_or_replay';
  -- Both sides are hashed again, so the time this takes says nothing about the right answer.
  elsif not exists (select 1 from unnest(array[k.secret, case when k.previous_until > now() then k.previous end]) as key where key is not null and extensions.digest(encode(extensions.hmac(convert_to(t || '.' || p_body, 'UTF8'), convert_to(key, 'UTF8'), 'sha256'), 'hex'), 'sha256') = extensions.digest(given, 'sha256')) then why := 'signature_mismatch'; end if;
  if why is null then update public.price_suppliers set last_seen_at = now() where id = p_supplier; else update public.price_suppliers set last_refused_at = now(), last_refused_why = why where id = p_supplier; end if;
  return why;
end $$;

/* The same page: same store, same path, and every choice in our own address. Other parameters don't matter. */
create function private.same_page(p_ours text, p_theirs text) returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_theirs ~* '^https://' and regexp_replace(lower(substring(p_ours from '^https://([^/?#]+)')), '^www\.', '') = regexp_replace(lower(substring(p_theirs from '^https://([^/?#]+)')), '^www\.', '')
    and rtrim(coalesce(substring(p_ours from '^https://[^/?#]+([^?#]*)'), ''), '/') = rtrim(coalesce(substring(p_theirs from '^https://[^/?#]+([^?#]*)'), ''), '/')
    and coalesce(string_to_array(substring(p_ours from '\?([^#]*)'), '&'), '{}') <@ coalesce(string_to_array(substring(p_theirs from '\?([^#]*)'), '&'), '{}'), false) $$;

/* Pages at this supplier's stores that somebody follows. It says nothing about who follows them. A page whose option isn't in its address is left out, because the address wouldn't show the right one. */
create function private.supplier_pages(p_supplier uuid) returns table (listing public.product_listings, source_id uuid) language sql stable security definer set search_path = '' as $$
  select l, d.id from public.data_sources d join public.retailer_access_policies ap on ap.retailer_id = d.retailer_id and ap.access <> 'disabled' join public.retailer_adapters ra on ra.retailer_id = d.retailer_id and ra.enabled
    join public.product_listings l on l.retailer_id = d.retailer_id and l.owner_id is null and (l.variant_key = '' or strpos(l.url, l.variant_key) > 0)
  where d.supplier_id = p_supplier and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e where ml.listing_id = l.id and e.plan_id is not null) $$;

create function private.answer(p_status int, p_body jsonb) returns jsonb language sql immutable set search_path = '' as $$ select jsonb_build_object('status', p_status, 'body', p_body) $$;

create function public.supplier_products(p_supplier uuid, p_signature text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare why text := private.supplier_refusal(p_supplier, p_signature, '');
begin
  if why is not null then return private.answer(401, jsonb_build_object('error', why)); end if;
  begin perform private.hit_rate_limit('supplier-list:' || p_supplier, 30, interval '1 minute'); exception when raise_exception then return private.answer(429, '{"error": "rate_limited"}'); end;
  return private.answer(200, jsonb_build_object('mode', (select case when live then 'live' else 'test' end from public.price_suppliers where id = p_supplier),
    'stores', (select coalesce(jsonb_agg(r.name order by r.name), '[]') from public.data_sources d join public.retailers r on r.id = d.retailer_id where d.supplier_id = p_supplier),
    'products', (select coalesce(jsonb_agg(jsonb_build_object('productId', (p.listing).id, 'productName', (p.listing).title, 'url', (p.listing).url, 'store', r.name, 'currency', 'AUD') order by r.name, (p.listing).url), '[]')
      from private.supplier_pages(p_supplier) p join public.retailers r on r.id = (p.listing).retailer_id)));
end $$;

/*
  One message. The answer says what became of it: accepted (a price that is now on its way through the ordinary checks), checked
  (it is good, but nothing is recorded: the connection is in test mode, or it was the practice product), noted (understood, and
  there is nothing to record) or refused.
*/
create function public.supplier_event(p_supplier uuid, p_signature text, p_body text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; eid text; why text := private.supplier_refusal(p_supplier, p_signature, p_body); res text; code text; pid text; l public.product_listings; src uuid; is_live boolean; price numeric; rrp numeric; seen timestamptz; old public.supplier_events; availability text; c int;
begin
  if why is not null then return private.answer(401, jsonb_build_object('error', why)); end if;
  begin perform private.hit_rate_limit('supplier:' || p_supplier, 300, interval '1 minute'); exception when raise_exception then return private.answer(429, '{"error": "rate_limited"}'); end;
  begin v := p_body::jsonb; exception when data_exception then return private.answer(400, '{"error": "not_json"}'); end;
  if jsonb_typeof(v) <> 'object' then return private.answer(400, '{"error": "not_json"}'); end if;
  select live into is_live from public.price_suppliers where id = p_supplier;
  if v ->> 'eventType' = 'connection.test' then return private.answer(200, jsonb_build_object('result', 'connected', 'mode', case when is_live then 'live' else 'test' end)); end if;
  eid := v ->> 'eventId'; pid := v ->> 'productId';
  if v ->> 'eventType' is distinct from 'price.monitor.result' then return private.answer(400, '{"error": "unknown_event_type"}'); end if;
  if eid is null or eid !~ '^[A-Za-z0-9_.:-]{1,128}$' then return private.answer(400, '{"error": "bad_event_id"}'); end if;
  if v ->> 'status' is null or v ->> 'status' not in ('success', 'failed', 'ambiguous') then return private.answer(400, '{"error": "bad_status"}'); end if;

  -- A message that was sent again is answered the same way and counted once.
  perform pg_advisory_xact_lock(hashtext('supplier:' || p_supplier || eid));
  select * into old from public.supplier_events where supplier_id = p_supplier and event_id = eid;
  if old.result = 'accepted' then
    update public.supplier_events set times = times + 1 where supplier_id = p_supplier and event_id = eid;
    return private.answer(200, jsonb_build_object('result', 'accepted', 'duplicate', true));
  end if;

  begin seen := (v ->> 'observedAt')::timestamptz; exception when data_exception then seen := null; end;
  if pid is distinct from 'practice' then
    select (x.listing).id, (x.listing).retailer_id, (x.listing).url, x.source_id into l.id, l.retailer_id, l.url, src from private.supplier_pages(p_supplier) x where (x.listing).id::text = lower(pid);
  end if;
  if l.id is null and pid is distinct from 'practice' then res := 'refused'; code := 'unknown_product';
  elsif v ->> 'status' <> 'success' then res := 'noted'; code := left(regexp_replace(coalesce(v ->> 'errorCode', v ->> 'status'), '[^A-Za-z0-9_]', '', 'g'), 60);
  elsif jsonb_typeof(v -> 'price') is distinct from 'number' or (v ->> 'price')::numeric not between 0.01 and 1000000 or (v ->> 'price')::numeric <> round((v ->> 'price')::numeric, 2) then res := 'refused'; code := 'bad_price';
  elsif v ->> 'currency' is distinct from 'AUD' then res := 'refused'; code := 'not_aud';
  elsif jsonb_typeof(v -> 'confidence') = 'number' and (v ->> 'confidence')::numeric < 0.6 then res := 'refused'; code := 'low_confidence';
  elsif seen is null or seen > now() + interval '5 minutes' then res := 'refused'; code := 'bad_time';
  elsif seen < now() - interval '6 hours' then res := 'noted'; code := 'too_old';
  -- The price has to come from the product's own page. A search result or another page isn't evidence of it.
  elsif pid is distinct from 'practice' and not private.same_page(l.url, v ->> 'sourceUrl') then res := 'refused'; code := 'wrong_page';
  elsif pid = 'practice' or not is_live then res := 'checked'; code := case when is_live then 'practice' else 'test_mode' end;
  elsif exists (select 1 from public.source_items where source_id = src and key = l.id::text and (item ->> 'observed_at')::timestamptz > seen) then res := 'noted'; code := 'newer_price_known';
  else res := 'accepted'; end if;
  if v ->> 'status' = 'success' and code is distinct from 'bad_price' then price := (v ->> 'price')::numeric; c := round(price * 100); end if;

  if res = 'accepted' then
    rrp := case when jsonb_typeof(v -> 'rrp') = 'number' and (v ->> 'rrp')::numeric > price and (v ->> 'rrp')::numeric <= 1000000 then (v ->> 'rrp')::numeric end;
    availability := case regexp_replace(lower(coalesce(v ->> 'availability', '')), '^https?://schema\.org/|[^a-z]', '', 'g') when 'instock' then 'in_stock' when 'outofstock' then 'out_of_stock' when 'soldout' then 'out_of_stock' when 'preorder' then 'preorder' when 'backorder' then 'backorder' when 'limitedavailability' then 'limited' when 'limited' then 'limited' else 'unknown' end;
    insert into public.source_items as i (source_id, key, url_key, item)
      select src, l.id::text, x.url || case when x.variant_key = '' then '' else '#' || x.variant_key end, jsonb_build_object('url', x.url, 'id', null, 'gtin', null, 'mpn', null, 'title', x.title, 'brand', null, 'imageUrl', null, 'cents', c, 'currency', 'AUD', 'originalCents', round(rrp * 100)::int, 'stock', availability, 'observed_at', seen)
        from public.product_listings x where x.id = l.id
      on conflict (source_id, key) do update set url_key = excluded.url_key, item = excluded.item, seen_at = now();
    update public.data_sources set last_run_at = now(), last_ok_at = now(), last_error = null, items = (select count(*) from public.source_items where source_id = src) where id = src;
    update public.product_listings set next_check_at = now() where id = l.id;
  end if;
  insert into public.supplier_events as e (supplier_id, event_id, listing_id, result, reason, cents, observed_at) values (p_supplier, eid, l.id, res, code, c, seen)
    on conflict (supplier_id, event_id) do update set received_at = now(), times = e.times + 1, listing_id = excluded.listing_id, result = excluded.result, reason = excluded.reason, cents = excluded.cents, observed_at = excluded.observed_at;
  return private.answer(case when res = 'refused' then 422 else 200 end, jsonb_strip_nulls(jsonb_build_object('result', res, 'reason', code)));
end $$;

-- Administration ----------------------------------------------------------------------------------------------------------------
create function public.admin_suppliers() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return jsonb_build_object(
    'stores', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'may_visit', private.may_visit(r.id)) order by private.may_visit(r.id), r.name), '[]') from public.retailers r),
    'suppliers', (select coalesce(jsonb_agg(to_jsonb(s) || jsonb_build_object(
        'stores', (select coalesce(jsonb_agg(r.name order by r.name), '[]') from public.data_sources d join public.retailers r on r.id = d.retailer_id where d.supplier_id = s.id),
        'store_ids', (select coalesce(jsonb_agg(d.retailer_id), '[]') from public.data_sources d where d.supplier_id = s.id), 'products', (select count(*) from private.supplier_pages(s.id)),
        'old_key_until', (select k.previous_until from private.price_supplier_keys k where k.supplier_id = s.id and k.previous_until > now()),
        'day', (select coalesce(jsonb_object_agg(result, n), '{}') from (select result, count(*) as n from public.supplier_events e where e.supplier_id = s.id and e.received_at > now() - interval '1 day' group by result) x)) order by s.closed_at nulls first, s.created_at), '[]') from public.price_suppliers s),
    'events', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select e.*, s.name as supplier, r.name as store, coalesce(l.title, l.url) as product from public.supplier_events e join public.price_suppliers s on s.id = e.supplier_id left join public.product_listings l on l.id = e.listing_id left join public.retailers r on r.id = l.retailer_id order by e.received_at desc limit 50) x));
end $$;

create function private.set_supplier_stores(p_id uuid, p_stores uuid[]) returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(cardinality(p_stores), 0) not between 1 and 50 or exists (select 1 from unnest(p_stores) x where x is null or not exists (select 1 from public.retailers where id = x)) then raise exception 'choose_stores'; end if;
  delete from public.data_sources where supplier_id = p_id and retailer_id <> all (p_stores);
  insert into public.data_sources (kind, name, retailer_id, url, format, currency, basis, enabled, created_by, supplier_id)
    select 'feed', s.name, x, 'https://supplier.invalid/' || s.id, 'json', 'AUD', s.basis, s.live, auth.uid(), s.id from public.price_suppliers s cross join (select distinct unnest(p_stores) as x) y where s.id = p_id
    on conflict (supplier_id, retailer_id) where supplier_id is not null do nothing;
end $$;

/* Makes a connection and returns its key. The key can't be read again. */
create function public.admin_add_supplier(p_name text, p_basis text, p_stores uuid[], p_reason text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare why text; sid uuid; key text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if char_length(trim(coalesce(p_basis, ''))) < 10 then raise exception 'basis_required'; end if;
  insert into public.price_suppliers (name, basis, created_by) values (trim(p_name), trim(p_basis), auth.uid()) returning id into sid;
  insert into private.price_supplier_keys (supplier_id, secret) values (sid, key);
  perform private.set_supplier_stores(sid, p_stores);
  perform private.audit('supplier.add', 'supplier', sid::text, null, jsonb_build_object('name', trim(p_name), 'basis', trim(p_basis), 'stores', p_stores), why);
  return jsonb_build_object('id', sid, 'key', key);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

/* live and test switch recording. new_key replaces the key, and the old one works for a day. close ends the connection for good, at once. */
create function public.admin_supplier(p_id uuid, p_action text, p_stores uuid[], p_reason text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare why text; s public.price_suppliers; key text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into s from public.price_suppliers where id = p_id for update; if s.id is null or s.closed_at is not null then raise exception 'not_found'; end if;
  if p_action in ('live', 'test') then
    if s.live = (p_action = 'live') then raise exception 'no_change'; end if;
    update public.price_suppliers set live = p_action = 'live' where id = p_id; update public.data_sources set enabled = p_action = 'live' where supplier_id = p_id;
  elsif p_action = 'stores' then perform private.set_supplier_stores(p_id, p_stores);
  elsif p_action = 'new_key' then key := encode(extensions.gen_random_bytes(32), 'hex'); update private.price_supplier_keys set previous = secret, previous_until = now() + interval '1 day', secret = key where supplier_id = p_id;
  elsif p_action = 'close' then update public.price_suppliers set closed_at = now(), live = false where id = p_id; delete from private.price_supplier_keys where supplier_id = p_id; delete from public.data_sources where supplier_id = p_id;
  else raise exception 'bad_input'; end if;
  perform private.audit('supplier.' || p_action, 'supplier', p_id::text, jsonb_build_object('live', s.live), case when p_action = 'stores' then jsonb_build_object('stores', p_stores) end, why);
  return jsonb_build_object('id', p_id, 'key', key);
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig, n.nspname, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname, p.proname) in (('private', 'supplier_refusal'), ('private', 'same_page'), ('private', 'supplier_pages'), ('private', 'answer'), ('private', 'set_supplier_stores'), ('public', 'supplier_products'), ('public', 'supplier_event'), ('public', 'admin_suppliers'), ('public', 'admin_add_supplier'), ('public', 'admin_supplier')) loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    -- The website calls these two for a supplier who has no account. They do nothing without a good signature.
    if f.proname in ('supplier_products', 'supplier_event') then execute format('grant execute on function %s to anon', f.sig); elsif f.proname like 'admin%' then execute format('grant execute on function %s to authenticated', f.sig); end if;
  end loop;
end $$;
notify pgrst, 'reload schema';
