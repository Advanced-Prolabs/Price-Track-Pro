-- When a scheduled check can't get a price, we ask the outside supplier for it. The request is signed with the connection's own
-- key and goes to an address an administrator entered. The answer comes back the way every price from a supplier does.
-- There are two kinds of connection. Staff read the page themselves and type the price in. An automated tool reads it by program.
-- A store that refuses automated checks goes to staff only, unless a person has recorded the store's permission.
-- Nothing in this file opens a store. The database sends the request, so the tracker needs no update.
create extension if not exists pg_net;

alter table public.price_suppliers add column ask_url text, add column entry text not null default 'automated' check (entry in ('automated', 'manual'));
comment on column public.price_suppliers.entry is 'manual: people read the page in an ordinary browser and type the price in. automated: a program reads it. Chosen once, when the connection is made.';
alter table public.supplier_events add column entered_by text;
comment on column public.supplier_events.entered_by is 'The supplier''s own reference for the person who read the price. Not a name.';
comment on column public.price_suppliers.ask_url is 'Where we ask for a price we could not get. Empty means we never ask.';
create table public.supplier_asks (
  id uuid primary key default gen_random_uuid(), supplier_id uuid not null references public.price_suppliers on delete cascade,
  -- Empty for a practice request.
  listing_id uuid references public.product_listings on delete cascade, reason text not null, asked_at timestamptz not null default now(),
  net_id bigint, status int, problem text
);
create index on public.supplier_asks (supplier_id, listing_id, asked_at desc);
create index on public.supplier_asks (listing_id);
create index on public.supplier_asks (asked_at desc);
alter table public.supplier_asks enable row level security; revoke all on public.supplier_asks from anon, authenticated; grant all on public.supplier_asks to service_role;

/* Whether a store's products may be handed to an automated tool. Allowed is a person's record of what the store agreed to. A store nobody reviewed counts only while it hasn't refused us. */
create function private.may_hand_on(p_retailer uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.retailer_access_policies ap where ap.retailer_id = p_retailer and (ap.access = 'allowed' or ap.access = 'unreviewed' and private.may_check(ap.access)
    and (ap.blocked_until is null or ap.blocked_until < now()) and not exists (select 1 from public.product_listings l where l.retailer_id = ap.retailer_id and l.last_status = 'blocked'))) $$;

/* As before, and an automated tool no longer gets the products of a store that refuses automated checks. */
create or replace function private.supplier_pages(p_supplier uuid) returns table (listing public.product_listings, source_id uuid) language sql stable security definer set search_path = '' as $$
  select l, d.id from public.data_sources d join public.price_suppliers s on s.id = d.supplier_id join public.retailer_access_policies ap on ap.retailer_id = d.retailer_id and ap.access <> 'disabled' join public.retailer_adapters ra on ra.retailer_id = d.retailer_id and ra.enabled
    join public.product_listings l on l.retailer_id = d.retailer_id and l.owner_id is null and (l.variant_key = '' or strpos(l.url, l.variant_key) > 0)
  where d.supplier_id = p_supplier and (s.entry = 'manual' or private.may_hand_on(d.retailer_id))
    and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e where ml.listing_id = l.id and e.plan_id is not null) $$;

/* Sends one request. Without a listing it is the practice product, which is never recorded. */
create function private.ask_supplier(p_supplier uuid, p_listing uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare s public.price_suppliers; key text; ask uuid := gen_random_uuid(); body jsonb; t bigint := extract(epoch from now())::bigint; n bigint;
begin
  select * into s from public.price_suppliers where id = p_supplier and closed_at is null; select secret into key from private.price_supplier_keys where supplier_id = p_supplier;
  if s.ask_url is null or key is null then return null; end if;
  body := jsonb_build_object('eventType', 'price.request', 'requestId', ask, 'requestedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'reason', p_reason, 'currency', 'AUD')
    || coalesce((select jsonb_build_object('productId', l.id, 'productName', l.title, 'url', l.url, 'store', r.name) from public.product_listings l join public.retailers r on r.id = l.retailer_id where l.id = p_listing),
      '{"productId": "practice", "productName": "Practice product", "url": "https://example.com/practice-product", "store": "Practice store"}');
  -- pg_net sends exactly body::text, so that is what is signed.
  n := net.http_post(url := s.ask_url, body := body, timeout_milliseconds := 10000, headers := jsonb_build_object('content-type', 'application/json', 'user-agent', 'PriceTrackPro/1.0',
    'x-pricetrack-signature', 't=' || t || ',v1=' || encode(extensions.hmac(convert_to(t || '.' || body::text, 'UTF8'), convert_to(key, 'UTF8'), 'sha256'), 'hex')));
  insert into public.supplier_asks (id, supplier_id, listing_id, reason, net_id) values (ask, p_supplier, p_listing, p_reason, n);
  return ask;
end $$;

/*
  Runs with the ordinary schedule. A page is asked for after a check that found no price, and again after each later check that
  finds none. Where we don't visit the store, there is no check to wait for, so the store's own
  time between checks is used. A page is never asked for more often than that.
*/
create function private.ask_suppliers() returns int language plpgsql security definer set search_path = '' as $$
declare a record; n int := 0;
begin
  update public.supplier_asks x set status = r.status_code, problem = case when r.timed_out then 'timed_out' when r.status_code is null then 'unreachable' end from net._http_response r
    where r.id = x.net_id and x.status is null and x.problem is null and x.asked_at > now() - interval '6 hours';
  for a in select s.id as supplier, (p.listing).id as listing, case when v.visit then (p.listing).last_reason else 'not_visited' end as reason
      from public.price_suppliers s cross join lateral private.supplier_pages(s.id) p join public.retailer_access_policies ap on ap.retailer_id = (p.listing).retailer_id
      cross join lateral (select private.may_visit(ap.retailer_id) as visit, make_interval(mins => ap.min_interval_minutes) as gap) v
      left join lateral (select max(k.asked_at) as at from public.supplier_asks k where k.supplier_id = s.id and k.listing_id = (p.listing).id) k on true
    where s.live and s.closed_at is null and s.ask_url is not null and (k.at is null or k.at < now() - v.gap)
      -- The link itself is wrong, or a choice is missing. Nobody can find a price for that.
      and coalesce((p.listing).last_reason, '') not in ('unsafe_url', 'unsupported_content', 'not_found', 'not_a_product_page', 'variant_required', 'variant_not_found')
      and case when v.visit then (p.listing).last_status in ('extraction_failed', 'blocked', 'unverified') and (p.listing).last_checked_at > coalesce(k.at, '-infinity')
        else (p.listing).last_status is distinct from 'product_unavailable' and coalesce((p.listing).last_confirmed_at, '-infinity') < now() - v.gap end
    order by k.at nulls first limit 50 loop
    if private.ask_supplier(a.supplier, a.listing, coalesce(a.reason, 'no_price')) is not null then n := n + 1; end if;
  end loop;
  return n;
-- Asking somebody else must never stop our own checks.
exception when others then raise warning 'ask_suppliers: %', sqlerrm; return 0;
end $$;

do $$ declare f record; src text; begin
  for f in select * from (values
    ('private.enqueue_due_checks(integer)', E'then return 0; end if;\n', E'then return 0; end if;\n  perform private.ask_suppliers();\n'),
    -- Staff say who read the price. A message that a program wrote is refused on their connection.
    ('public.supplier_event(uuid,text,text)', 'is_live boolean; price', 'is_live boolean; by_hand boolean; staff text; price'),
    ('public.supplier_event(uuid,text,text)', 'select live into is_live from', 'select live, entry = ''manual'' into is_live, by_hand from'),
    ('public.supplier_event(uuid,text,text)', '  elsif jsonb_typeof(v -> ''price'')', E'  elsif by_hand and coalesce(v ->> ''extractionMethod'', ''manual'') <> ''manual'' then res := ''refused''; code := ''not_by_hand'';\n  elsif by_hand and coalesce(v ->> ''enteredBy'', '''') !~ ''^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$'' then res := ''refused''; code := ''staff_needed'';\n  elsif jsonb_typeof(v -> ''price'')'),
    ('public.supplier_event(uuid,text,text)', '  insert into public.supplier_events as e (supplier_id, event_id, listing_id, result, reason, cents, observed_at) values (p_supplier, eid, l.id, res, code, c, seen)', E'  if by_hand and v ->> ''enteredBy'' ~ ''^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$'' then staff := v ->> ''enteredBy''; end if;\n  insert into public.supplier_events as e (supplier_id, event_id, listing_id, result, reason, cents, observed_at, entered_by) values (p_supplier, eid, l.id, res, code, c, seen, staff)'),
    ('public.supplier_event(uuid,text,text)', 'observed_at = excluded.observed_at;', 'observed_at = excluded.observed_at, entered_by = excluded.entered_by;'),
    ('private.browser_maintenance()', E'\nbegin\n', E'\nbegin\n  delete from public.supplier_asks where asked_at < now() - interval ''90 days'';\n')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), '');
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

-- Administration ----------------------------------------------------------------------------------------------------------------
create function public.admin_supplier_asks() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return jsonb_build_object(
    'held', (select coalesce(jsonb_agg(jsonb_build_object('supplier_id', d.supplier_id, 'id', r.id, 'name', r.name) order by r.name), '[]') from public.data_sources d join public.retailers r on r.id = d.retailer_id join public.price_suppliers s on s.id = d.supplier_id and s.entry = 'automated' where not private.may_hand_on(r.id)),
    'asks', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select k.id, k.supplier_id, k.asked_at, k.reason, coalesce(k.status, n.status_code) as status, coalesce(k.problem, case when n.timed_out then 'timed_out' when n.id is not null and n.status_code is null then 'unreachable' end) as problem,
        s.name as supplier, r.name as store, case when k.listing_id is null then 'Practice product' else coalesce(l.title, l.url) end as product,
        (select e.result from public.supplier_events e where e.supplier_id = k.supplier_id and e.listing_id = k.listing_id and e.received_at > k.asked_at order by e.received_at limit 1) as answer
      from public.supplier_asks k join public.price_suppliers s on s.id = k.supplier_id left join public.product_listings l on l.id = k.listing_id left join public.retailers r on r.id = l.retailer_id
        left join net._http_response n on n.id = k.net_id and k.asked_at > now() - interval '6 hours' order by k.asked_at desc limit 50) x));
end $$;

/* Makes a connection of either kind and returns its key. The kind can't be changed later, so a tool can't be moved onto a staff connection. */
drop function public.admin_add_supplier(text, text, uuid[], text);
create function public.admin_add_supplier(p_name text, p_basis text, p_stores uuid[], p_reason text, p_entry text default 'automated') returns jsonb language plpgsql security definer set search_path = '' as $$
declare why text; sid uuid; key text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if char_length(trim(coalesce(p_basis, ''))) < 10 then raise exception 'basis_required'; end if;
  insert into public.price_suppliers (name, basis, created_by, entry) values (trim(p_name), trim(p_basis), auth.uid(), p_entry) returning id into sid;
  insert into private.price_supplier_keys (supplier_id, secret) values (sid, key);
  perform private.set_supplier_stores(sid, p_stores);
  perform private.audit('supplier.add', 'supplier', sid::text, null, jsonb_build_object('name', trim(p_name), 'basis', trim(p_basis), 'stores', p_stores, 'entry', p_entry), why);
  return jsonb_build_object('id', sid, 'key', key);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

/* Sets or clears the address. It has to be a public https address with a name, so that a request can't be pointed at a machine inside a network. */
create function public.admin_supplier_address(p_id uuid, p_url text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; s public.price_suppliers; u text := nullif(trim(coalesce(p_url, '')), '');
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into s from public.price_suppliers where id = p_id for update; if s.id is null or s.closed_at is not null then raise exception 'not_found'; end if;
  if char_length(u) > 500 or u !~* '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{2,5})?(/[^\s#]*)?$' or u ~* '^https://[^/:]*\.(local|localhost|internal|lan|home|arpa|invalid|test)(:|/|$)' then raise exception 'public_address'; end if;
  if u is not distinct from s.ask_url then raise exception 'no_change'; end if;
  update public.price_suppliers set ask_url = u where id = p_id;
  perform private.audit('supplier.address', 'supplier', p_id::text, jsonb_build_object('ask_url', s.ask_url), jsonb_build_object('ask_url', u), why);
end $$;

/* Sends a made-up product to the address, in test mode too. */
create function public.admin_supplier_practice(p_id uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason); perform private.hit_rate_limit('supplier-practice:' || p_id, 10, interval '1 minute');
  if private.ask_supplier(p_id, null, 'practice') is null then raise exception 'address_needed'; end if;
  perform private.audit('supplier.practice', 'supplier', p_id::text, null, null, why);
end $$;

revoke execute on function private.may_hand_on(uuid), private.ask_supplier(uuid, uuid, text), private.ask_suppliers(), public.admin_add_supplier(text, text, uuid[], text, text), public.admin_supplier_asks(), public.admin_supplier_address(uuid, text, text), public.admin_supplier_practice(uuid, text) from public, anon, authenticated;
grant execute on function public.admin_add_supplier(text, text, uuid[], text, text), public.admin_supplier_asks(), public.admin_supplier_address(uuid, text, text), public.admin_supplier_practice(uuid, text) to authenticated;
notify pgrst, 'reload schema';
