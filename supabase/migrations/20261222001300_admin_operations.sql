-- Administration: retailers, jobs, price reviews, product matches and extraction reports.
create function public.admin_extraction_summary(p_days int default 14) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare d int := least(greatest(coalesce(p_days, 14), 1), 90); today date := (now() at time zone 'Australia/Sydney')::date;
begin
  perform private.require('operations.read');
  return (with m as (select *, case when status in ('confirmed', 'probable', 'product_unavailable') then 'read' when status in ('price_changed_unexpectedly', 'unverified', 'rejected') then 'held' when status = 'blocked' then 'refused' else 'failed' end as outcome
      from public.extraction_metrics where day > today - d),
    w as (select * from public.worker_heartbeats where last_seen_at > now() - interval '2 minutes')
    select jsonb_build_object(
      'days', (select jsonb_agg(jsonb_build_object('day', g::date, 'read', coalesce(x.r, 0), 'held', coalesce(x.h, 0), 'failed', coalesce(x.f, 0), 'refused', coalesce(x.b, 0)) order by g) from generate_series(today - d + 1, today, interval '1 day') g
        left join (select day, sum(runs) filter (where outcome = 'read') r, sum(runs) filter (where outcome = 'held') h, sum(runs) filter (where outcome = 'failed') f, sum(runs) filter (where outcome = 'refused') b from m group by day) x on x.day = g::date),
      'avg_ms', (select round(sum(total_ms) / nullif(sum(runs), 0)) from m),
      'methods', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select method, sum(runs) as runs, round(sum(total_ms) / nullif(sum(runs), 0)) as avg_ms, sum(runs) filter (where outcome in ('read', 'held')) as ok from m group by method order by 2 desc) x),
      'confidence', (select jsonb_agg(jsonb_build_object('label', b.label, 'n', (select count(*) from public.price_observations o where o.amount_cents is not null and o.observed_at > now() - make_interval(days => d) and o.confidence between b.lo and b.hi)) order by b.lo)
        from (values ('Under 50', 0, 49), ('50 to 69', 50, 69), ('70 to 84', 70, 84), ('85 to 100', 85, 100)) b(label, lo, hi)),
      'reasons', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select coalesce(split_part(last_error, ':', 1), 'unknown') as reason, count(*) as n from public.monitoring_jobs where status in ('failed', 'dead') and finished_at > now() - make_interval(days => d) group by 1 order by 2 desc limit 10) x),
      'queue', jsonb_build_object('ready', (select count(*) from public.monitoring_jobs where status = 'queued' and run_at <= now()), 'waiting', (select count(*) from public.monitoring_jobs where status = 'queued' and run_at > now()),
        'running', (select count(*) from public.monitoring_jobs where status = 'running'), 'dead_24h', (select count(*) from public.monitoring_jobs where status = 'dead' and finished_at > now() - interval '1 day'),
        'oldest_ready_at', (select min(run_at) from public.monitoring_jobs where status = 'queued' and run_at <= now()), 'limit', private.setting('max_concurrent_jobs', '10')),
      'held_open', (select count(*) from public.price_observations where status = 'price_changed_unexpectedly' and reviewed_at is null), 'matches_open', (select count(*) from public.product_match_reviews where status = 'open'),
      'generic_retailers', (select count(*) from public.retailer_adapters where adapter_id = 'generic'), 'blocked_retailers', (select count(*) from public.retailer_access_policies where blocked_until > now()),
      'workers', (select coalesce(jsonb_agg(to_jsonb(x) order by x.last_seen_at desc), '[]') from (select *, last_seen_at > now() - interval '2 minutes' as online from public.worker_heartbeats) x), 'slots', (select coalesce(sum((stats ->> 'slots')::int), 0) from w)));
end $$;

create function public.admin_retailers(p_query text default '', p_filter text default '', p_id uuid default null) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare today date := (now() at time zone 'Australia/Sydney')::date;
begin
  perform private.require('operations.read');
  return (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (
    select r.id, r.name, r.homepage, r.is_curated, r.known_issues, (select array_agg(domain) from public.retailer_domains d where d.retailer_id = r.id) as domains, to_jsonb(ap) - 'retailer_id' as policy, to_jsonb(ra) - 'retailer_id' as adapter,
      (select count(*) from public.product_listings l where l.retailer_id = r.id) as listings, m.runs, m.ok
    from public.retailers r join public.retailer_access_policies ap on ap.retailer_id = r.id join public.retailer_adapters ra on ra.retailer_id = r.id
    left join lateral (select coalesce(sum(runs), 0) as runs, coalesce(sum(runs) filter (where status not in ('extraction_failed', 'blocked')), 0) as ok from public.extraction_metrics where retailer_id = r.id and day > today - 30) m on true
    where (p_id is null or r.id = p_id) and (coalesce(p_query, '') = '' or strpos(lower(r.name), lower(trim(p_query))) > 0 or exists (select 1 from public.retailer_domains d where d.retailer_id = r.id and strpos(d.domain, lower(trim(p_query))) > 0))
      and case coalesce(p_filter, '') when 'off' then ap.access in ('restricted', 'disabled') or not ra.enabled when 'unreviewed' then ap.access = 'unreviewed' when 'blocked' then ap.blocked_until > now() when 'generic' then ra.adapter_id = 'generic' else true end
    order by r.is_curated desc, m.runs desc, r.name limit 200) x);
end $$;

create function public.admin_update_retailer(p_id uuid, p jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.retailer_access_policies; n public.retailer_access_policies; a public.retailer_adapters; issues text; on_ boolean := (p ->> 'enabled')::boolean; decided boolean;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into o from public.retailer_access_policies where retailer_id = p_id for update; select * into a from public.retailer_adapters where retailer_id = p_id; select known_issues into issues from public.retailers where id = p_id;
  if o.retailer_id is null then raise exception 'not_found'; end if;
  if on_ is null then raise exception 'bad_input'; end if;
  decided := p ->> 'access' is distinct from o.access;
  -- "Allowed" records a person's reading of the store's own rules, so it needs the page they read and what they found.
  if p ->> 'access' = 'allowed' and (coalesce(p ->> 'terms_url', '') !~ '^https://' or char_length(coalesce(p ->> 'review_note', '')) < 10) then raise exception 'review_needed'; end if;
  if p ->> 'access' = 'unreviewed' and ((p ->> 'min_interval_minutes')::int < 720 or (p ->> 'max_concurrency')::int > 1) then raise exception 'unreviewed_limits'; end if;
  update public.retailer_access_policies set access = p ->> 'access', terms_url = nullif(p ->> 'terms_url', ''), review_note = nullif(left(p ->> 'review_note', 2000), ''), allow_browser = (p ->> 'allow_browser')::boolean, allow_shared_history = (p ->> 'allow_shared_history')::boolean,
    min_interval_minutes = (p ->> 'min_interval_minutes')::int, max_concurrency = (p ->> 'max_concurrency')::int, min_delay_seconds = (p ->> 'min_delay_seconds')::int,
    reviewed_at = case when decided then now() else reviewed_at end, reviewed_by = case when decided then auth.uid() else reviewed_by end where retailer_id = p_id returning * into n;
  update public.retailer_adapters set enabled = on_, last_validated_at = case when (p ->> 'validated')::boolean then now() else last_validated_at end where retailer_id = p_id;
  update public.retailers set known_issues = nullif(left(p ->> 'known_issues', 2000), '') where id = p_id;
  if n.access in ('restricted', 'disabled') or not on_ then
    update public.monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'retailer switched off' where retailer_id = p_id and status = 'queued' and kind <> 'preview';
  end if;
  perform private.audit('retailer.update', 'retailer', p_id::text, to_jsonb(o) - 'last_request_at' || jsonb_build_object('enabled', a.enabled, 'known_issues', issues), to_jsonb(n) - 'last_request_at' || jsonb_build_object('enabled', on_, 'known_issues', p ->> 'known_issues', 'validated', p -> 'validated'), why);
exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then raise exception 'bad_input';
end $$;

-- Queues a fresh check, within the store's own limits. A finished job is never reopened, so its record stays true.
create function private.queue_check(p_listing uuid, p_priority int) returns boolean language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.monitoring_jobs (kind, listing_id, retailer_id, priority) select 'recheck', l.id, l.retailer_id, p_priority from public.product_listings l
    join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access in ('allowed', 'unreviewed') and (ap.blocked_until is null or ap.blocked_until < now())
    join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled where l.id = p_listing on conflict do nothing;
  get diagnostics n = row_count; return n > 0;
end $$;
create function public.admin_retry_job(p_job uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; j public.monitoring_jobs;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into j from public.monitoring_jobs where id = p_job;
  if j.id is null or j.listing_id is null or j.status not in ('failed', 'dead', 'cancelled') then raise exception 'not_retryable'; end if;
  if not private.queue_check(j.listing_id, 20) then raise exception 'check_not_possible'; end if;
  perform private.audit('job.retry', 'job', p_job::text, jsonb_build_object('status', j.status, 'error', j.last_error), null, why);
end $$;
create function public.admin_retry_failed(p_retailer uuid, p_reason text) returns int language plpgsql security definer set search_path = '' as $$
declare why text; n int;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select count(*) filter (where private.queue_check(id, 60)) into n from (select l.id from public.product_listings l where l.last_status = 'extraction_failed' and (p_retailer is null or l.retailer_id = p_retailer)
    and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id where ml.listing_id = l.id and m.status = 'active') order by l.last_checked_at limit 200) x;
  perform private.audit('job.retry_failed', 'retailer', p_retailer::text, null, jsonb_build_object('queued', n), why);
  return n;
end $$;
create function public.admin_cancel_job(p_job uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  update public.monitoring_jobs set status = 'cancelled', finished_at = now(), last_error = 'cancelled by an administrator' where id = p_job and status = 'queued' and kind <> 'preview';
  if not found then raise exception 'not_cancellable'; end if;
  perform private.audit('job.cancel', 'job', p_job::text, null, null, why);
end $$;

-- Works out a listing's current figures and one day's summary again from its confirmed readings.
create function private.rebuild_listing(p_listing uuid, p_at timestamptz) returns void language plpgsql security definer set search_path = '' as $$
declare c record; low record; prev record; d date := (p_at at time zone 'Australia/Sydney')::date;
begin
  select * into c from public.price_observations where listing_id = p_listing and status = 'confirmed' order by observed_at desc, id limit 1;
  select * into low from public.price_observations where listing_id = p_listing and status = 'confirmed' order by amount_cents, observed_at limit 1;
  select * into prev from public.price_observations where listing_id = p_listing and status = 'confirmed' and amount_cents <> c.amount_cents order by observed_at desc limit 1;
  update public.product_listings set current_cents = c.amount_cents, currency = c.currency, original_cents = c.original_cents, discount_pct = c.discount_pct, last_confirmed_at = c.observed_at, previous_cents = prev.amount_cents,
    price_changed_at = case when prev.id is null then null else (select min(observed_at) from public.price_observations where listing_id = p_listing and status = 'confirmed' and observed_at > prev.observed_at) end,
    low_cents = low.amount_cents, low_at = low.observed_at, high_cents = (select max(amount_cents) from public.price_observations where listing_id = p_listing and status = 'confirmed'),
    first_confirmed_at = (select min(observed_at) from public.price_observations where listing_id = p_listing and status = 'confirmed') where id = p_listing;
  delete from public.price_history_aggregates where listing_id = p_listing and day = d;
  insert into public.price_history_aggregates (listing_id, day, min_cents, max_cents, close_cents, observations, currency)
    select p_listing, d, min(amount_cents), max(amount_cents), (array_agg(amount_cents order by observed_at desc))[1], count(*), (array_agg(currency order by observed_at desc))[1]
    from public.price_observations where listing_id = p_listing and status = 'confirmed' and (observed_at at time zone 'Australia/Sydney')::date = d having count(*) > 0;
end $$;

create function public.admin_review_price(p_observation uuid, p_decision text, p_reason text) returns text language plpgsql security definer set search_path = '' as $$
declare why text; o public.price_observations; l public.product_listings; queued boolean; soft boolean; newest boolean;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select listing_id into o.listing_id from public.price_observations where id = p_observation;
  select * into l from public.product_listings where id = o.listing_id for update;
  select * into o from public.price_observations where id = p_observation for update;
  if o.id is null or o.amount_cents is null then raise exception 'not_found'; end if;
  if p_decision = 'approve' then
    if o.status not in ('price_changed_unexpectedly', 'unverified', 'probable', 'rejected') then raise exception 'no_change'; end if;
    if o.currency is distinct from 'AUD' then raise exception 'not_aud'; end if;
    newest := l.last_confirmed_at is null or o.observed_at > l.last_confirmed_at;
    update public.price_observations set status = 'confirmed', reviewed_by = auth.uid(), reviewed_at = now() where id = o.id;
    -- When only the size of the change was doubted, the next reading at this price is accepted by the tracker, which
    -- also sends every alert. Other doubts would be raised again, so the price is published now.
    soft := newest and l.held_cents = o.amount_cents and not exists (select 1 from public.price_validation_results where observation_id = o.id and not passed and check_name <> 'expected_range')
      and exists (select 1 from public.price_validation_results where observation_id = o.id and not passed and check_name = 'expected_range') and o.confidence >= 70;
    queued := newest and private.queue_check(l.id, 5);
    if not (soft and queued) then perform private.rebuild_listing(l.id, o.observed_at); end if;
    perform private.audit('price.approve', 'observation', o.id::text, jsonb_build_object('status', o.status), jsonb_build_object('status', 'confirmed', 'cents', o.amount_cents, 'listing_id', l.id), why);
    return case when soft and queued then 'rechecking' else 'published' end;
  elsif p_decision = 'reject' then
    if o.status = 'rejected' then raise exception 'no_change'; end if;
    update public.price_observations set status = 'rejected', reviewed_by = auth.uid(), reviewed_at = now() where id = o.id;
    if l.held_cents = o.amount_cents then update public.product_listings set held_cents = null, held_count = 0 where id = l.id; end if;
    if o.status = 'confirmed' then perform private.rebuild_listing(l.id, o.observed_at); end if;
    perform private.audit('price.reject', 'observation', o.id::text, jsonb_build_object('status', o.status, 'cents', o.amount_cents), jsonb_build_object('status', 'rejected', 'listing_id', l.id), why);
    return 'rejected';
  end if;
  raise exception 'bad_input';
end $$;

create function private.move_listing(p_listing uuid, p_product uuid) returns void language plpgsql security definer set search_path = '' as $$
declare old uuid;
begin
  select product_id into old from public.product_listings where id = p_listing for update;
  update public.product_listings set product_id = p_product, match_status = 'confirmed', match_confidence = 100, match_basis = 'manual' where id = p_listing;
  update public.price_observations set product_id = p_product where listing_id = p_listing;
  -- A customer's item follows the store page unless it also holds pages that stay with the old product.
  update public.monitored_products m set product_id = p_product where m.product_id is not distinct from old and exists (select 1 from public.monitored_listings ml where ml.monitored_product_id = m.id and ml.listing_id = p_listing)
    and not exists (select 1 from public.monitored_listings ml join public.product_listings l on l.id = ml.listing_id where ml.monitored_product_id = m.id and l.id <> p_listing and l.product_id is not distinct from old);
end $$;
create function public.admin_resolve_match(p_listing uuid, p_review uuid, p_decision text, p_product uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; l public.product_listings; target uuid := p_product;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into l from public.product_listings where id = p_listing for update;
  if l.id is null then raise exception 'not_found'; end if;
  if p_review is not null and not exists (select 1 from public.product_match_reviews where id = p_review and listing_id = p_listing and status = 'open') then raise exception 'no_change'; end if;
  if p_decision = 'move' then
    if not exists (select 1 from public.products where id = target) then raise exception 'not_found'; end if;
    if target = l.product_id then raise exception 'no_change'; end if;
    perform private.move_listing(p_listing, target);
  elsif p_decision = 'split' then
    insert into public.products (name, brand, model, colour, size, identity_confidence, reviewed_at) values (left(coalesce(nullif(l.identity ->> 'name', ''), l.title, 'Unnamed product'), 300), l.identity ->> 'brand', l.identity ->> 'model', l.identity ->> 'colour', l.identity ->> 'size', 60, now()) returning id into target;
    perform private.move_listing(p_listing, target);
  elsif p_decision = 'keep' then
    target := l.product_id; if target is null then raise exception 'not_found'; end if;
    update public.product_listings set match_status = 'confirmed' where id = p_listing;
  else raise exception 'bad_input'; end if;
  update public.product_match_reviews set status = case when p_decision = 'keep' then 'rejected' else 'accepted' end, resolved_by = auth.uid(), resolved_at = now() where id = p_review;
  perform private.audit('match.' || p_decision, 'listing', p_listing::text, jsonb_build_object('product_id', l.product_id, 'match_status', l.match_status), jsonb_build_object('product_id', target), why);
end $$;
create function public.admin_update_product(p_id uuid, p jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.products; n public.products;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into o from public.products where id = p_id for update; if o.id is null then raise exception 'not_found'; end if;
  if char_length(trim(coalesce(p ->> 'name', ''))) < 2 then raise exception 'bad_input'; end if;
  update public.products set name = left(trim(p ->> 'name'), 300), brand = nullif(left(trim(p ->> 'brand'), 120), ''), brand_key = nullif(p ->> 'brand_key', ''), model = nullif(left(trim(p ->> 'model'), 120), ''), category = nullif(left(trim(p ->> 'category'), 120), ''),
    colour = nullif(left(trim(p ->> 'colour'), 80), ''), size = nullif(left(trim(p ->> 'size'), 80), ''), reviewed_at = now() where id = p_id returning * into n;
  perform private.audit('product.update', 'product', p_id::text, to_jsonb(o) - 'specifications', to_jsonb(n) - 'specifications', why);
end $$;

create function public.admin_history_summary() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return (select jsonb_build_object('readings', count(*), 'confirmed', count(*) filter (where status = 'confirmed'), 'held', count(*) filter (where status = 'price_changed_unexpectedly'), 'rejected', count(*) filter (where status = 'rejected'),
    'first_at', min(observed_at) filter (where status = 'confirmed'), 'pages', count(distinct listing_id) filter (where status = 'confirmed'), 'products', count(distinct product_id) filter (where status = 'confirmed')) from public.price_observations);
end $$;

create function public.admin_notifications(p_days int default 7) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare since timestamptz := now() - make_interval(days => least(greatest(coalesce(p_days, 7), 1), 90));
begin
  perform private.require('operations.read');
  return jsonb_build_object(
    'deliveries', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select channel, status, count(*) as n from public.notification_deliveries where created_at >= since group by 1, 2) x),
    'alerts', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select rule_type, count(*) as n from public.alerts where created_at >= since group by 1 order by 2 desc) x),
    'waiting', (select count(*) from public.notification_deliveries where status = 'pending' and next_attempt_at < now() - interval '5 minutes'),
    'problems', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select id, user_id, channel, template, status, attempts, last_error, created_at from public.notification_deliveries where status in ('failed', 'suppressed') and created_at >= since order by created_at desc limit 100) x));
end $$;
-- An SMS that failed may still have arrived, so only email is sent again.
create function public.admin_retry_delivery(p_id uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  update public.notification_deliveries set status = 'pending', attempts = 0, next_attempt_at = now(), last_error = null where id = p_id and status = 'failed' and channel = 'email';
  if not found then raise exception 'not_retryable'; end if;
  perform private.audit('delivery.retry', 'delivery', p_id::text, null, null, why);
end $$;

-- The slowest any page may be checked, whatever a plan or store allows. Used to ease load across the whole service.
insert into public.system_settings (key, value, description) values ('global_min_interval_minutes', '15', 'No page is checked more often than this, in minutes');
create function private.apply_global_interval() returns trigger language plpgsql security definer set search_path = '' as $$
declare m int := (private.setting('global_min_interval_minutes', '15'))::text::int;
begin
  if m > 15 and new.next_check_at is not null and new.last_checked_at is not null then new.next_check_at := greatest(new.next_check_at, new.last_checked_at + make_interval(mins => m)); end if;
  return new;
end $$;
create trigger global_interval before update of next_check_at on public.product_listings for each row execute function private.apply_global_interval();

grant execute on function public.admin_extraction_summary(int), public.admin_retailers(text, text, uuid), public.admin_update_retailer(uuid, jsonb, text), public.admin_retry_job(uuid, text), public.admin_retry_failed(uuid, text), public.admin_cancel_job(uuid, text),
  public.admin_review_price(uuid, text, text), public.admin_resolve_match(uuid, uuid, text, uuid, text), public.admin_update_product(uuid, jsonb, text), public.admin_history_summary(), public.admin_notifications(int), public.admin_retry_delivery(uuid, text) to authenticated;
