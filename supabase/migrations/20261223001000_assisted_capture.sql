-- Customer-assisted capture. A store that refuses our browser can still be followed: the customer opens the product in
-- their own browser and sends that one page. Such a price is theirs alone. What everyone shares is how a store's pages are
-- read, never what a customer saw there.

-- Settings and agreement ------------------------------------------------------------------------------------------------------
insert into public.system_settings (key, value, description) values
 ('capture_enabled', 'true', 'Customers can capture a product page in their own browser'), ('capture_refresh_hours', '72', 'Hours after which a captured price is shown as out of date'),
 ('capture_page_days', '7', 'Days that the cleaned copy of a captured page is kept'), ('capture_log_days', '365', 'Days that the record of a capture is kept') on conflict (key) do nothing;
alter table public.privacy_consents drop constraint privacy_consents_purpose_check, add constraint privacy_consents_purpose_check check (purpose in ('marketing_email', 'marketing_sms', 'sms_alerts', 'email_alerts', 'email_reminders', 'assisted_capture'));
create function private.may_capture(uid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select granted from public.privacy_consents where user_id = uid and purpose = 'assisted_capture' order by created_at desc limit 1), false) $$;

alter table public.retailer_access_policies add column assisted boolean not null default true;
comment on column public.retailer_access_policies.assisted is 'Customers may capture pages of this store in their own browser. It never lets our own checker visit the store.';

-- A customer's own page -------------------------------------------------------------------------------------------------------
-- The same tables hold it, so its history, alerts and comparisons work like any other. The owner is part of the variant
-- key, so there is still one shared row for each page and option.
alter table public.product_listings add column owner_id uuid references public.profiles on delete cascade,
  add constraint owned_key check ((owner_id is not null) = (variant_key like '~%'));
create index on public.product_listings (owner_id) where owner_id is not null;
create function private.owned_key(uid uuid, p_variant text) returns text language sql immutable set search_path = '' as $$ select '~' || uid || '~' || coalesce(p_variant, '') $$;
create function private.plain_variant(p_key text) returns text language sql immutable set search_path = '' as $$ select case when p_key like '~%' then substr(p_key, 39) else p_key end $$;

/* Our own checker never opens a page for a captured product, whatever sets its next check. */
create function private.never_scheduled() returns trigger language plpgsql set search_path = '' as $$ begin new.next_check_at := null; return new; end $$;
create trigger owned_never_scheduled before insert or update on public.product_listings for each row when (new.owner_id is not null) execute function private.never_scheduled();
create function private.guard_owned_listing() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.product_listings l join public.monitored_products m on m.id = new.monitored_product_id where l.id = new.listing_id and l.owner_id is not null and l.owner_id <> m.user_id) then raise exception 'not_found'; end if;
  return new;
end $$;
create trigger guard_owned before insert or update on public.monitored_listings for each row execute function private.guard_owned_listing();
drop policy listing_read on public.product_listings;
create policy listing_read on public.product_listings for select to authenticated using (case when owner_id is not null then owner_id = (select auth.uid()) or (select private.has_permission('operations.read'))
  else private.watches_listing(id) or (select private.has_permission('operations.read')) or (match_status in ('matched', 'confirmed') and last_confirmed_at is not null and (select private.is_entitled(auth.uid()))) end);

-- Everything that is shared leaves these pages out. Only that one condition changes in each function.
do $$ declare f record; src text; begin
  for f in select * from (values
    ('public.product_history(uuid,integer)', 'and l.match_status in (', 'and l.owner_id is null and l.match_status in ('),
    ('public.product_stats(uuid)', 'and l.match_status in (', 'and l.owner_id is null and l.match_status in ('),
    ('public.search_products(text)', 'and l.match_status in (', 'and l.owner_id is null and l.match_status in ('),
    ('public.alternatives(uuid)', 'exists (select 1 from mine) and l.last_status', 'exists (select 1 from mine) and l.owner_id is null and l.last_status'),
    ('private.compatibility(uuid)', 'from public.product_listings where retailer_id = p_retailer)', 'from public.product_listings where retailer_id = p_retailer and owner_id is null)'),
    ('private.queue_tests(uuid,text[])', 'l.retailer_id = v.retailer_id and l.last_status', 'l.retailer_id = v.retailer_id and l.owner_id is null and l.last_status'),
    ('private.queue_check(uuid,integer)', 'ra.enabled where l.id = p_listing', 'ra.enabled where l.owner_id is null and l.id = p_listing'),
    ('private.queue_human_price(uuid,integer,text,text)', 'from public.product_listings where id = p_listing)', 'from public.product_listings where id = p_listing and owner_id is null)'),
    -- An administrator can't send our own browser to a customer's private page either.
    ('public.admin_open_browser(uuid,text,uuid,uuid,text)', 'perform private.require(''operations.write''); why := private.reason(p_reason);', 'perform private.require(''operations.write''); why := private.reason(p_reason); if exists (select 1 from public.product_listings where id = p_listing and owner_id is not null) then raise exception ''not_found''; end if;'),
    ('public.admin_start_diagnosis(text,uuid,boolean,text)', 'perform private.require(''operations.write''); why := private.reason(p_reason);', 'perform private.require(''operations.write''); why := private.reason(p_reason); if exists (select 1 from public.product_listings where id = p_listing and owner_id is not null) then raise exception ''not_found''; end if;'),
    ('public.store_check(text)', 'return jsonb_build_object(''open'', r.open or private.has_source(r.id), ''store'', r.name);', 'return jsonb_build_object(''open'', r.open or private.has_source(r.id), ''store'', r.name, ''assisted'', private.assisted_on(r.id));')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), '');
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

alter table public.price_observations drop constraint price_observations_channel_check, add constraint price_observations_channel_check check (channel in ('feed', 'page', 'public_data', 'browser', 'adapter', 'provider', 'human', 'assisted'));

-- Captures ----------------------------------------------------------------------------------------------------------------------
create table public.captures (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles on delete cascade,
  listing_id uuid references public.product_listings on delete cascade,
  retailer_id uuid not null references public.retailers on delete cascade,
  kind text not null check (kind in ('register', 'refresh')),
  url text not null check (char_length(url) <= 2000),
  -- received: waiting to be recorded. recorded: the price is in the history. review: held or not certain. failed: no price.
  status text not null default 'received' check (status in ('received', 'processing', 'recorded', 'review', 'failed', 'cancelled')),
  -- The cleaned page, without cookies, sign-in details, forms or account parts. Removed after capture_page_days.
  page jsonb,
  -- The price that the customer said they see. It helps when the page alone doesn't prove which amount is the price.
  agreed_cents int check (agreed_cents > 0),
  result jsonb not null default '{}', reason text, requests int not null default 0, extension text,
  attempts int not null default 0, locked_until timestamptz,
  created_at timestamptz not null default now(), finished_at timestamptz
);
create index on public.captures (user_id, created_at desc);
create index on public.captures (listing_id);
create index on public.captures (retailer_id, created_at desc);
create index captures_waiting on public.captures (created_at) where status in ('received', 'processing');

-- What everyone shares about a store: how its pages are read. No price, customer, cookie or address value is in here.
create table public.capture_profiles (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade, revision int not null,
  -- learning: not proven. validated: agreed with the page on enough products. approved: a person allowed it to count fully.
  status text not null default 'learning' check (status in ('learning', 'validated', 'approved', 'suspended', 'revoked')),
  config jsonb not null, basis text[] not null default '{}', structure text,
  needs_review boolean not null default false, review_reason text,
  created_at timestamptz not null default now(), last_used_at timestamptz, last_ok_at timestamptz, decided_by uuid, decided_at timestamptz,
  unique (retailer_id, revision)
);
create unique index one_profile_in_use on public.capture_profiles (retailer_id) where status in ('learning', 'validated', 'approved');
create table public.capture_profile_results (
  profile_id uuid references public.capture_profiles on delete cascade, page text not null, agreed boolean not null, at timestamptz not null default now(), primary key (profile_id, page)
);
create table public.capture_endpoints (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  host text not null, path text not null, keys text[] not null default '{}',
  -- The address with its product number replaced, such as https://shop/api/{sku}. Null when it can't be made from the page.
  template text,
  own boolean not null, method text not null default 'GET',
  -- Names and kinds of fields only, never their values.
  response_schema jsonb not null default '{}', schema_hash text not null, earlier_schema jsonb,
  fields jsonb not null default '[]',
  signed_in boolean not null default false, session_keys boolean not null default false,
  times_seen int not null default 0, first_at timestamptz not null default now(), last_at timestamptz not null default now(),
  needs_review boolean not null default false,
  decision text check (decision in ('APPROVED_REUSABLE', 'PERMISSION_REQUIRED', 'PROHIBITED_OR_RESTRICTED')), basis text, terms_url text, decided_by uuid, decided_at timestamptz,
  source_id uuid references public.data_sources on delete set null,
  unique (retailer_id, host, path)
);
create index on public.capture_endpoints (source_id);
create table public.capture_endpoint_pages (endpoint_id uuid references public.capture_endpoints on delete cascade, page text not null, primary key (endpoint_id, page));

do $$ declare t text; begin
  foreach t in array array['captures', 'capture_profiles', 'capture_profile_results', 'capture_endpoints', 'capture_endpoint_pages'] loop
    execute format('alter table public.%I enable row level security', t); execute format('revoke all on public.%I from anon, authenticated', t); execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
grant select (id, user_id, listing_id, retailer_id, kind, url, status, result, reason, requests, created_at, finished_at) on public.captures to authenticated;
create policy own_read on public.captures for select to authenticated using (user_id = (select auth.uid()));

-- How each store can be followed ---------------------------------------------------------------------------------------------------
create function private.assisted_on(p_retailer uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select private.setting('capture_enabled', 'true') = 'true' and exists (select 1 from public.retailer_access_policies ap where ap.retailer_id = p_retailer and ap.assisted and ap.access <> 'disabled') $$;
/* Whether our own checks cover this store well. */
create function private.automatic(p_retailer uuid) returns boolean language sql stable security definer set search_path = '' as $$ select private.may_visit(p_retailer) or private.has_source(p_retailer) $$;

/* What may be done with a request that pages make. A request tied to a customer's own session can never be approved. */
create function private.eligibility(e public.capture_endpoints) returns text language sql stable security definer set search_path = '' as $$
  select case when e.signed_in or e.session_keys then 'CUSTOMER_SESSION_DEPENDENT'
    when (select access from public.retailer_access_policies where retailer_id = e.retailer_id) = 'disabled' then 'PROHIBITED_OR_RESTRICTED'
    when e.decision is not null then e.decision
    when (select access from public.retailer_access_policies where retailer_id = e.retailer_id) = 'restricted' then 'PROHIBITED_OR_RESTRICTED'
    when not e.fields @> '[{"field":"price"}]' or (select count(*) from public.capture_endpoint_pages p where p.endpoint_id = e.id) < 2 then 'INSUFFICIENT_EVIDENCE'
    else 'PERMISSION_REQUIRED' end $$;

create function private.capture_status(p_retailer uuid) returns text language sql stable security definer set search_path = '' as $$
  with s as (select private.assisted_on(p_retailer) as assisted, private.automatic(p_retailer) as automatic, private.compatibility(p_retailer) as works, ap.access, ra.enabled,
      exists (select 1 from public.captures c where c.retailer_id = p_retailer and c.status = 'recorded') as captured
    from public.retailer_access_policies ap join public.retailer_adapters ra using (retailer_id) where ap.retailer_id = p_retailer),
  e as (select private.eligibility(x) as v from public.capture_endpoints x where x.retailer_id = p_retailer and x.fields @> '[{"field":"price"}]')
  select case when s.access = 'disabled' or (not s.enabled and not s.assisted) then 'RETAILER_UNAVAILABLE'
    when s.automatic and s.works in ('unreliable', 'needs_person') then 'AUTOMATION_UNRELIABLE' when s.automatic then 'STANDARD_AUTOMATION_AVAILABLE'
    when not s.assisted then 'AUTOMATION_BLOCKED' when not s.captured then 'CAPTURE_REQUIRED'
    when exists (select 1 from e) and not exists (select 1 from e where v <> 'CUSTOMER_SESSION_DEPENDENT') then 'SESSION_DEPENDENT'
    when exists (select 1 from e where v = 'PERMISSION_REQUIRED') then 'PERMISSION_REVIEW_REQUIRED' else 'USER_ASSISTED_CAPTURE_AVAILABLE' end from s $$;

/* As before for shared pages. A page that its customer captures is never called monitored:
   capture: waiting for the first one. assisted: captured lately. refresh: the price is out of date. recapture: a second look is needed. */
create or replace function public.monitoring_state(l public.product_listings) returns text language sql stable security definer set search_path = '' as $$
  select case
    when l.owner_id is not null then case when l.last_status = 'price_changed_unexpectedly' then 'recapture' when l.last_confirmed_at is null then 'capture' when l.last_status = 'product_unavailable' then 'gone'
      when l.last_confirmed_at < now() - make_interval(hours => (private.setting('capture_refresh_hours', '72'))::text::int) then 'refresh' else 'assisted' end
    when not private.may_visit(l.retailer_id) and not (private.has_source(l.retailer_id) and (l.last_status = 'confirmed' or l.last_confirmed_at is null)) then 'unavailable'
    when l.last_status = 'blocked' then 'unavailable'
    when l.last_confirmed_at is null then 'pending'
    when l.last_status = 'product_unavailable' then 'gone'
    when l.last_status <> 'confirmed' then 'trouble'
    when l.next_check_at < now() - interval '30 minutes' then 'delayed' else 'active' end $$;

-- Customers ------------------------------------------------------------------------------------------------------------------------
/* What the website and the extension say about a page before anything is captured. */
create function public.capture_info(p_url text, p_variant text default '') returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r record; l record;
begin
  select rt.id, rt.name into r from public.retailers rt where private.on_store(rt.id, p_url) limit 1;
  if r.id is null then return jsonb_build_object('store', null, 'consent', private.may_capture(uid)); end if;
  select x.id, x.title, m.id as monitored, m.name, public.monitoring_state(x) as state, x.owner_id is not null as own into l from public.product_listings x join public.monitored_listings ml on ml.listing_id = x.id join public.monitored_products m on m.id = ml.monitored_product_id
    where m.user_id = uid and x.url = p_url and private.plain_variant(x.variant_key) = coalesce(p_variant, '') order by x.owner_id is null limit 1;
  return jsonb_build_object('store', r.name, 'status', private.capture_status(r.id), 'assisted', private.assisted_on(r.id), 'automatic', private.automatic(r.id), 'needed', private.needs_capture(r.id, p_url, p_variant), 'consent', private.may_capture(uid),
    'monitored', l.monitored, 'listing', l.id, 'name', l.name, 'state', l.state, 'own', coalesce(l.own, false),
    'waiting', (select coalesce(jsonb_agg(jsonb_build_object('listing', q.id, 'name', q.name)), '[]') from (select x.id, m.name from public.product_listings x join public.monitored_listings ml on ml.listing_id = x.id join public.monitored_products m on m.id = ml.monitored_product_id
      where x.owner_id = uid and m.user_id = uid and x.retailer_id = r.id and x.url <> p_url and x.last_confirmed_at is null order by x.created_at desc limit 3) q));
end $$;

/* Finds or makes the customer's own page. A shared page they already follow gives way to it, with its alerts. */
create function private.own_listing(uid uuid, p_retailer uuid, p_url text, p_variant text, p_name text, p_monitored uuid) returns table (listing uuid, monitored uuid) language plpgsql security definer set search_path = '' as $$
declare o public.product_listings; s public.product_listings; m uuid; begun int;
begin
  perform pg_advisory_xact_lock(hashtext('own:' || uid || p_url));
  select * into s from public.product_listings where url = p_url and variant_key = coalesce(p_variant, '');
  insert into public.product_listings as t (retailer_id, url, variant_key, owner_id, title, product_id, match_status, match_confidence, match_basis, identity, variant_label)
    values (p_retailer, p_url, private.owned_key(uid, p_variant), uid, coalesce(s.title, left(nullif(trim(p_name), ''), 300)), s.product_id, coalesce(s.match_status, 'unmatched'), coalesce(s.match_confidence, 0), s.match_basis, coalesce(s.identity, '{}'), s.variant_label)
    on conflict (url, variant_key) do update set retailer_id = excluded.retailer_id returning * into o;
  select ml.monitored_product_id into m from public.monitored_listings ml join public.monitored_products mp on mp.id = ml.monitored_product_id where ml.listing_id = o.id and mp.user_id = uid order by mp.created_at limit 1;
  if m is null and s.id is not null then
    select ml.monitored_product_id, ml.start_cents into m, begun from public.monitored_listings ml join public.monitored_products mp on mp.id = ml.monitored_product_id where ml.listing_id = s.id and mp.user_id = uid and (p_monitored is null or mp.id = p_monitored) order by mp.created_at limit 1;
    if m is not null then
      delete from public.monitored_listings where monitored_product_id = m and listing_id = s.id;
      insert into public.monitored_listings (monitored_product_id, listing_id, start_cents) values (m, o.id, begun);
      update public.monitoring_rules set listing_id = o.id where monitored_product_id = m and listing_id = s.id;
    end if;
  end if;
  if m is null then
    m := p_monitored;
    if m is null then insert into public.monitored_products (user_id, product_id, name, interval_minutes) values (uid, o.product_id, left(coalesce(nullif(trim(p_name), ''), o.title, 'Product'), 200), 360) returning id into m;
    elsif not exists (select 1 from public.monitored_products where id = m and user_id = uid) then raise exception 'not_found'; end if;
    insert into public.monitored_listings (monitored_product_id, listing_id, start_cents) values (m, o.id, o.current_cents);
  end if;
  return query select o.id, m;
end $$;

/* A shared page that our own checks don't cover, or not well. How this page is doing counts before how its store is doing. */
create function private.needs_capture(p_retailer uuid, p_url text, p_variant text) returns boolean language sql stable security definer set search_path = '' as $$
  select not private.automatic(p_retailer) or coalesce((select public.monitoring_state(l) not in ('active', 'delayed') from public.product_listings l where l.url = p_url and l.variant_key = coalesce(p_variant, '') and l.last_checked_at is not null),
    private.compatibility(p_retailer) in ('unreliable', 'needs_person')) $$;

/* Keeps a product at a store that we can't check, ready for its first capture. Nothing is opened. */
create function public.assisted_start(p_url text, p_variant text default '', p_name text default null, p_monitored uuid default null) returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r uuid;
begin
  if not private.is_entitled(uid) then raise exception 'no_active_plan'; end if;
  select id into r from public.retailers where private.on_store(id, p_url) limit 1; if r is null then raise exception 'store_unknown'; end if;
  if not private.assisted_on(r) then raise exception 'capture_off'; end if;
  if not private.needs_capture(r, p_url, p_variant) then raise exception 'automatic_available'; end if;
  perform private.hit_rate_limit('capture_start:' || uid, 60, interval '1 hour');
  return (select monitored from private.own_listing(uid, r, p_url, left(p_variant, 150), p_name, p_monitored));
end $$;

/* Takes one page that the customer chose to send. `p_listing` says which waiting product it is when the store moved the page. */
create function public.capture_submit(p_url text, p_variant text, p_page jsonb, p_extension text, p_name text default null, p_listing uuid default null) returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r uuid; x record; c uuid; known boolean;
begin
  if not private.is_entitled(uid) then raise exception 'no_active_plan'; end if;
  if not private.may_capture(uid) then raise exception 'capture_consent'; end if;
  select id into r from public.retailers where private.on_store(id, p_url) limit 1; if r is null then raise exception 'store_unknown'; end if;
  if not private.assisted_on(r) then raise exception 'capture_off'; end if;
  if jsonb_typeof(p_page) is distinct from 'object' or jsonb_typeof(p_page -> 'html') is distinct from 'string' or octet_length(p_page::text) > 4000000 then raise exception 'bad_capture'; end if;
  perform private.hit_rate_limit('capture:' || uid, 60, interval '1 hour'); perform private.hit_rate_limit('capture_day:' || uid, 300, interval '1 day');
  if p_listing is not null then
    select l.id as listing, m.id as monitored into x from public.product_listings l join public.monitored_listings ml on ml.listing_id = l.id join public.monitored_products m on m.id = ml.monitored_product_id where l.id = p_listing and l.owner_id = uid and l.retailer_id = r and l.last_confirmed_at is null and m.user_id = uid;
    if x.listing is null then raise exception 'not_found'; end if;
    -- From now on the product is known by the address the store really uses, unless the customer has that one already.
    if not exists (select 1 from public.product_listings where url = p_url and variant_key = private.owned_key(uid, left(p_variant, 150))) then update public.product_listings set url = p_url, variant_key = private.owned_key(uid, left(p_variant, 150)) where id = p_listing; end if;
  else
    if not exists (select 1 from public.product_listings where url = p_url and variant_key = private.owned_key(uid, left(p_variant, 150))) and not private.needs_capture(r, p_url, p_variant) then raise exception 'automatic_available'; end if;
    select * into x from private.own_listing(uid, r, p_url, left(p_variant, 150), p_name, null);
  end if;
  known := exists (select 1 from public.product_listings where id = x.listing and last_confirmed_at is not null);
  -- A page sent again before the last one was read replaces it.
  update public.captures set status = 'cancelled', page = null, finished_at = now() where listing_id = x.listing and status = 'received';
  insert into public.captures (user_id, listing_id, retailer_id, kind, url, page, extension, requests) values (uid, x.listing, r, case when known then 'refresh' else 'register' end, p_url, p_page, left(p_extension, 20), case when jsonb_typeof(p_page -> 'network') = 'array' then jsonb_array_length(p_page -> 'network') else 0 end) returning id into c;
  return jsonb_build_object('capture', c, 'listing', x.listing, 'monitored', x.monitored);
end $$;

/* "Yes, that is the price on my screen." */
create function public.capture_confirm(p_capture uuid, p_cents int) returns void language plpgsql security definer set search_path = '' as $$
declare c public.captures;
begin
  select * into c from public.captures where id = p_capture and user_id = auth.uid() for update; if c.id is null then raise exception 'not_found'; end if;
  if c.page is null or c.status in ('cancelled', 'recorded', 'failed') then raise exception 'capture_over'; end if; if p_cents is null or p_cents <= 0 then raise exception 'bad_input'; end if;
  update public.captures set agreed_cents = p_cents, status = case when status = 'review' then 'received' else status end, attempts = case when status = 'review' then 0 else attempts end, finished_at = null where id = c.id;
end $$;

/* Back to ordinary checks, once the store allows them or a permitted source covers it. */
create function public.assisted_to_automatic(p_listing uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); o public.product_listings; s uuid; m uuid; begun int; v text;
begin
  select * into o from public.product_listings where id = p_listing and owner_id = uid; if o.id is null then raise exception 'not_found'; end if;
  if not private.automatic(o.retailer_id) then raise exception 'store_closed'; end if; v := private.plain_variant(o.variant_key);
  -- Product details that a customer sent aren't trusted for everyone, except a product number that is part of the address itself.
  insert into public.product_listings as t (retailer_id, url, variant_key, identity, next_check_at) values (o.retailer_id, o.url, v,
      case when char_length(o.identity ->> 'sku') >= 4 and strpos(lower(o.url), lower(o.identity ->> 'sku')) > 0 then jsonb_build_object('sku', o.identity ->> 'sku') else '{}' end, now())
    on conflict (url, variant_key) do update set next_check_at = least(coalesce(t.next_check_at, 'infinity'), now()) returning id into s;
  select ml.monitored_product_id, ml.start_cents into m, begun from public.monitored_listings ml join public.monitored_products mp on mp.id = ml.monitored_product_id where ml.listing_id = o.id and mp.user_id = uid limit 1; if m is null then raise exception 'not_found'; end if;
  delete from public.monitored_listings where monitored_product_id = m and listing_id = o.id;
  insert into public.monitored_listings (monitored_product_id, listing_id, start_cents) values (m, s, begun) on conflict do nothing;
  update public.monitoring_rules set listing_id = s where monitored_product_id = m and listing_id = o.id;
  return m;
end $$;

/* The history of the customer's own captures, in the same form as the shared one. */
create function public.captured_history(p_monitored uuid, p_days int default 365) returns table (listing_id uuid, retailer text, day date, min_cents int, max_cents int, close_cents int, currency text) language sql stable security definer set search_path = '' as $$
  select a.listing_id, r.name, a.day, a.min_cents, a.max_cents, a.close_cents, a.currency from private.entitlement(auth.uid()) e join public.subscription_plans p on p.id = e.plan_id
    join public.product_listings l on l.owner_id = auth.uid() join public.monitored_listings ml on ml.listing_id = l.id and ml.monitored_product_id = p_monitored join public.retailers r on r.id = l.retailer_id join public.price_history_aggregates a on a.listing_id = l.id
  where a.day >= current_date - least(greatest(p_days, 1), p.history_days) order by a.day, r.name $$;

/* Taking the agreement back also removes the copies of pages that were sent. Prices already in the customer's history stay. */
create function private.on_capture_consent() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.purpose = 'assisted_capture' and not new.granted then
    update public.captures set page = null, status = case when status in ('received', 'processing') then 'cancelled' else status end, finished_at = coalesce(finished_at, now()) where user_id = new.user_id and (page is not null or status in ('received', 'processing'));
  end if; return new;
end $$;
create trigger capture_consent after insert on public.privacy_consents for each row execute function private.on_capture_consent();

/* A deleted account takes its own captured prices with it. Shared prices stay. */
create function private.remove_own_listings(p_ids uuid[]) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.alerts set observation_id = null, listing_id = null where listing_id = any (p_ids);
  delete from public.monitoring_rules where listing_id = any (p_ids); delete from public.monitored_listings where listing_id = any (p_ids);
  delete from public.price_history_aggregates where listing_id = any (p_ids); delete from public.price_observations where listing_id = any (p_ids);
  delete from public.product_listings where id = any (p_ids) and owner_id is not null;
end $$;
create function private.on_profile_delete() returns trigger language plpgsql security definer set search_path = '' as $$
begin perform private.remove_own_listings(array(select id from public.product_listings where owner_id = old.id)); return old; end $$;
create trigger remove_own before delete on public.profiles for each row execute function private.on_profile_delete();

-- The tracker ------------------------------------------------------------------------------------------------------------------------
create function private.claim_capture(lease_seconds int default 120) returns setof public.captures language sql security definer set search_path = '' as $$
  update public.captures set status = 'processing', attempts = attempts + 1, locked_until = now() + make_interval(secs => lease_seconds) where id = (
    select id from public.captures where page is not null and attempts < 3 and (status = 'received' and coalesce(locked_until, '-infinity') < now() or status = 'processing' and locked_until < now()) order by created_at for update skip locked limit 1) returning * $$;
/* Whether a tracker that knows about captures is running. An earlier version leaves them waiting. */
create function public.captures_running() returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes' and stats ->> 'captures' = 'true') $$;

do $$ declare src text := replace(pg_get_functiondef('private.browser_maintenance()'::regprocedure), chr(13), ''); more text := E'
  update public.captures set status = ''failed'', reason = ''internal'', finished_at = now() where status in (''received'', ''processing'') and (attempts >= 3 and locked_until < now() or created_at < now() - interval ''14 days'');
  update public.captures set page = null where page is not null and status not in (''received'', ''processing'') and created_at < now() - make_interval(days => (private.setting(''capture_page_days'', ''7''))::text::int);
  delete from public.captures where created_at < now() - make_interval(days => (private.setting(''capture_log_days'', ''365''))::text::int);
  perform private.remove_own_listings(array(select l.id from public.product_listings l where l.owner_id is not null and coalesce(l.last_checked_at, l.created_at) < now() - interval ''90 days'' and not exists (select 1 from public.monitored_listings ml where ml.listing_id = l.id) limit 500));
'; begin
  if strpos(src, E'\nbegin\n') = 0 then raise exception 'Unexpected version of browser_maintenance'; end if;
  execute overlay(src placing E'\nbegin\n' || more from strpos(src, E'\nbegin\n') for 7);
  src := replace(pg_get_functiondef('public.export_my_data()'::regprocedure), chr(13), '');
  if strpos(src, '''roles'', (select') = 0 then raise exception 'Unexpected version of export_my_data'; end if;
  execute replace(src, '''roles'', (select', '''captures'', (select coalesce(jsonb_agg(to_jsonb(c)), ''[]'') from public.captures c where user_id = auth.uid()),
    ''captured_prices'', (select coalesce(jsonb_agg(jsonb_build_object(''url'', l.url, ''at'', o.observed_at, ''cents'', o.amount_cents, ''currency'', o.currency, ''status'', o.status)), ''[]'') from public.price_observations o join public.product_listings l on l.id = o.listing_id where l.owner_id = auth.uid()),
    ''roles'', (select');
end $$;

-- Administration -----------------------------------------------------------------------------------------------------------------------
create function public.admin_captures() returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare day0 timestamptz := now() - interval '30 days';
begin
  perform private.require('operations.read');
  return (with c as (select retailer_id, count(*) as all_, count(*) filter (where status = 'recorded') as ok, count(*) filter (where status = 'failed') as failed, count(*) filter (where status = 'review') as review, count(*) filter (where status in ('received', 'processing')) as waiting, count(*) filter (where kind = 'refresh') as refreshes, count(distinct user_id) as people, max(finished_at) filter (where status = 'recorded') as last_ok
      from public.captures where created_at > day0 and status <> 'cancelled' group by retailer_id),
    e as (select x.*, private.eligibility(x) as eligibility, (select count(*) from public.capture_endpoint_pages p where p.endpoint_id = x.id) as pages from public.capture_endpoints x),
    s as (select r.id, r.name, private.capture_status(r.id) as status, private.compatibility(r.id) as automation, ap.assisted, ap.access, ap.review_note, private.automatic(r.id) as automatic,
        coalesce(c.all_, 0) as captures, coalesce(c.ok, 0) as ok, coalesce(c.failed, 0) as failed, coalesce(c.review, 0) as review, coalesce(c.waiting, 0) as waiting, coalesce(c.refreshes, 0) as refreshes, coalesce(c.people, 0) as people, c.last_ok,
        (select count(*) from public.product_listings l where l.retailer_id = r.id and l.owner_id is not null) as products, (select count(*) from e where e.retailer_id = r.id and e.fields @> '[{"field":"price"}]') as endpoints,
        (select to_jsonb(x) from (select f.category, f.last_at from public.failure_events f where f.retailer_id = r.id and f.category in ('captcha', 'automation_refused', 'policy_restricted', 'authentication_required', 'rate_limited') order by f.last_at desc limit 1) x) as refusal,
        (select to_jsonb(x) from (select p.id, p.revision, p.status, p.needs_review from public.capture_profiles p where p.retailer_id = r.id and p.status in ('learning', 'validated', 'approved')) x) as profile
      from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id left join c on c.retailer_id = r.id)
    select jsonb_build_object('stores', (select coalesce(jsonb_agg(to_jsonb(s) order by s.status in ('STANDARD_AUTOMATION_AVAILABLE'), s.name), '[]') from s),
      'statuses', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) as n from s group by status) x),
      'totals', (select jsonb_build_object('captures', coalesce(sum(captures), 0), 'ok', coalesce(sum(ok), 0), 'failed', coalesce(sum(failed), 0), 'review', coalesce(sum(review), 0), 'waiting', coalesce(sum(waiting), 0), 'refreshes', coalesce(sum(refreshes), 0), 'last_ok', max(last_ok)) from s),
      'due', (select count(*) from public.product_listings l where l.owner_id is not null and public.monitoring_state(l) in ('capture', 'refresh', 'recapture') and exists (select 1 from public.monitored_listings ml where ml.listing_id = l.id)),
      'endpoints', (select count(*) from e where fields @> '[{"field":"price"}]'), 'eligibility', (select coalesce(jsonb_object_agg(eligibility, n), '{}') from (select eligibility, count(*) as n from e group by eligibility) x),
      'profiles', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) as n from public.capture_profiles group by status) x),
      'to_review', (select count(*) from e where needs_review or eligibility = 'PERMISSION_REQUIRED' and decision is null) + (select count(*) from public.capture_profiles where needs_review and status in ('learning', 'validated', 'approved')),
      'daily', (select coalesce(jsonb_agg(to_jsonb(x) order by x.day), '[]') from (select (created_at at time zone 'Australia/Sydney')::date as day, count(*) as captures, count(*) filter (where status = 'recorded') as ok from public.captures where created_at > day0 and status <> 'cancelled' group by 1) x),
      'problems', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select k.id, k.status, k.reason, k.kind, k.created_at, k.extension, k.requests, r.name as store, r.id as store_id from public.captures k join public.retailers r on r.id = k.retailer_id where k.status in ('failed', 'review') order by k.created_at desc limit 25) x),
      'settings', (select jsonb_object_agg(key, value) from public.system_settings where key like 'capture\_%')));
end $$;

create function public.admin_store_captures(p_id uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read'); if not exists (select 1 from public.retailers where id = p_id) then raise exception 'not_found'; end if;
  return jsonb_build_object('store', (select jsonb_build_object('id', r.id, 'name', r.name, 'status', private.capture_status(r.id), 'automation', private.compatibility(r.id), 'automatic', private.automatic(r.id), 'assisted', ap.assisted, 'access', ap.access, 'terms_url', ap.terms_url, 'review_note', ap.review_note) from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id where r.id = p_id),
    'profiles', (select coalesce(jsonb_agg(to_jsonb(x) order by x.revision desc), '[]') from (select p.*, (select count(*) from public.capture_profile_results t where t.profile_id = p.id and t.agreed) as agreed, (select count(*) from public.capture_profile_results t where t.profile_id = p.id and not t.agreed) as disagreed from public.capture_profiles p where p.retailer_id = p_id order by p.revision desc limit 20) x),
    'endpoints', (select coalesce(jsonb_agg(to_jsonb(x) - 'retailer_id'), '[]') from (select e.*, private.eligibility(e) as eligibility, (select count(*) from public.capture_endpoint_pages p where p.endpoint_id = e.id) as pages, d.enabled as source_on, d.last_error as source_error, d.last_ok_at as source_ok_at from public.capture_endpoints e left join public.data_sources d on d.id = e.source_id where e.retailer_id = p_id order by e.fields @> '[{"field":"price"}]' desc, e.times_seen desc limit 60) x),
    'daily', (select coalesce(jsonb_agg(to_jsonb(x) order by x.day), '[]') from (select (created_at at time zone 'Australia/Sydney')::date as day, count(*) as captures, count(*) filter (where status = 'recorded') as ok from public.captures where retailer_id = p_id and created_at > now() - interval '30 days' and status <> 'cancelled' group by 1) x),
    'recent', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select id, kind, status, reason, requests, extension, created_at, finished_at from public.captures where retailer_id = p_id order by created_at desc limit 30) x));
end $$;

create function public.admin_set_assisted(p_retailer uuid, p_on boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; was boolean;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select assisted into was from public.retailer_access_policies where retailer_id = p_retailer for update; if was is null then raise exception 'not_found'; end if; if p_on is null then raise exception 'bad_input'; end if; if was = p_on then raise exception 'no_change'; end if;
  update public.retailer_access_policies set assisted = p_on where retailer_id = p_retailer;
  perform private.audit('capture.store', 'retailer', p_retailer::text, jsonb_build_object('assisted', was), jsonb_build_object('assisted', p_on), why);
end $$;

create function public.admin_capture_profile(p_id uuid, p_action text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; p public.capture_profiles; to_ text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into p from public.capture_profiles where id = p_id for update; if p.id is null then raise exception 'not_found'; end if;
  to_ := case p_action when 'approve' then 'approved' when 'suspend' then 'suspended' when 'revoke' then 'revoked' when 'keep' then p.status end; if to_ is null then raise exception 'bad_input'; end if;
  if p.status = 'revoked' or to_ = p.status and not p.needs_review then raise exception 'no_change'; end if;
  if to_ = 'approved' then
    if (select count(*) from public.capture_profile_results where profile_id = p.id and agreed) < 1 then raise exception 'no_proof'; end if;
    -- One set of rules is in use for each store.
    update public.capture_profiles set status = 'suspended' where retailer_id = p.retailer_id and id <> p.id and status in ('learning', 'validated', 'approved');
  end if;
  update public.capture_profiles set status = to_, needs_review = false, review_reason = null, decided_by = auth.uid(), decided_at = now() where id = p.id;
  perform private.audit('capture.profile', 'capture_profile', p.id::text, jsonb_build_object('status', p.status), jsonb_build_object('status', to_), why);
end $$;

/*
  Decides what may be done with a request. Approving it needs the written permission or public terms that allow it, and
  makes it a data source, which the tracker asks by itself, without any customer's session and within a daily limit.
*/
create function public.admin_capture_endpoint(p_id uuid, p_decision text, p_basis text, p_terms_url text, p_template text, p_mapping jsonb, p_daily int, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; e public.capture_endpoints; src uuid; was text; host text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into e from public.capture_endpoints where id = p_id for update; if e.id is null then raise exception 'not_found'; end if; was := private.eligibility(e);
  if p_decision is null or p_decision not in ('APPROVED_REUSABLE', 'PERMISSION_REQUIRED', 'PROHIBITED_OR_RESTRICTED') then raise exception 'bad_input'; end if;
  if p_decision = 'APPROVED_REUSABLE' then
    if e.signed_in or e.session_keys then raise exception 'session_dependent'; end if;
    if (select access from public.retailer_access_policies where retailer_id = e.retailer_id) = 'disabled' then raise exception 'store_closed'; end if;
    if char_length(trim(coalesce(p_basis, ''))) < 20 then raise exception 'basis_required'; end if;
    host := lower(substring(p_template from '^https://([^/?#:@{}]+)/')); if host is distinct from e.host or p_template !~ '\{(sku|gtin|url|slug)\}' or p_template ~ '\s' then raise exception 'bad_template'; end if;
    if jsonb_typeof(p_mapping) is distinct from 'object' or coalesce(p_mapping ->> 'price', '') = '' or coalesce(p_mapping ->> 'unit', '') not in ('dollars', 'cents') then raise exception 'bad_mapping'; end if;
    insert into public.data_sources as t (id, kind, name, retailer_id, url, format, mapping, currency, basis, enabled, daily_limit, created_by)
      values (coalesce(e.source_id, gen_random_uuid()), 'provider', left('Approved request ' || e.host || e.path, 80), e.retailer_id, p_template, 'json', p_mapping, 'AUD', trim(p_basis), true, least(greatest(coalesce(p_daily, 100), 1), 5000), auth.uid())
      on conflict (id) do update set url = excluded.url, mapping = excluded.mapping, basis = excluded.basis, enabled = true, daily_limit = excluded.daily_limit, last_error = null returning id into src;
  elsif e.source_id is not null then update public.data_sources set enabled = false where id = e.source_id; end if;
  update public.capture_endpoints set decision = p_decision, basis = nullif(left(trim(p_basis), 1000), ''), terms_url = nullif(left(trim(p_terms_url), 500), ''), needs_review = false, decided_by = auth.uid(), decided_at = now(), source_id = coalesce(src, source_id) where id = e.id;
  perform private.audit('capture.endpoint', 'capture_endpoint', e.id::text, jsonb_build_object('eligibility', was), jsonb_build_object('decision', p_decision, 'basis', p_basis, 'terms_url', p_terms_url, 'template', p_template), why);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

create function public.admin_capture_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_key is null or p_key not in ('capture_enabled', 'capture_refresh_hours', 'capture_page_days', 'capture_log_days') then raise exception 'setting_locked'; end if;
  if p_key = 'capture_enabled' then if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,4}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'capture_refresh_hours' and n not between 1 and 720 or p_key = 'capture_page_days' and n not between 1 and 30 or p_key = 'capture_log_days' and n not between 30 and 730 then raise exception 'bad_input'; end if;
  end if;
  select value into o from public.system_settings where key = p_key for update; if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname, p.proname) in (
    ('private', 'may_capture'), ('private', 'owned_key'), ('private', 'plain_variant'), ('private', 'never_scheduled'), ('private', 'guard_owned_listing'), ('private', 'assisted_on'), ('private', 'automatic'), ('private', 'eligibility'), ('private', 'capture_status'), ('private', 'own_listing'), ('private', 'needs_capture'), ('private', 'on_capture_consent'), ('private', 'remove_own_listings'), ('private', 'on_profile_delete'), ('private', 'claim_capture'),
    ('public', 'capture_info'), ('public', 'assisted_start'), ('public', 'capture_submit'), ('public', 'capture_confirm'), ('public', 'assisted_to_automatic'), ('public', 'captured_history'), ('public', 'captures_running'), ('public', 'admin_captures'), ('public', 'admin_store_captures'), ('public', 'admin_set_assisted'), ('public', 'admin_capture_profile'), ('public', 'admin_capture_endpoint'), ('public', 'admin_capture_setting')) loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to %s', f.sig, case when f.nspname = 'public' then 'authenticated, service_role' else 'service_role' end);
  end loop;
end $$;
notify pgrst, 'reload schema';
