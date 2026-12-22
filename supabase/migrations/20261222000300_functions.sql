-- Business rules that must hold whichever client calls.

create function private.setting(k text, fallback jsonb) returns jsonb language sql stable security definer set search_path = '' as
$$ select coalesce((select value from public.system_settings where key = k), fallback) $$;

create function private.hit_rate_limit(bucket_name text, max_hits int, win interval) returns void
language plpgsql security definer set search_path = '' as $$
declare w timestamptz := to_timestamp(floor(extract(epoch from now()) / extract(epoch from win)) * extract(epoch from win)); n int;
begin
  insert into private.rate_limits as r values (bucket_name, w, 1)
  on conflict (bucket, window_start) do update set hits = r.hits + 1 returning hits into n;
  if n > max_hits then raise exception 'rate_limited' using errcode = 'P0001'; end if;
end $$;

-- An address that differs only by case, dots or a +tag at Gmail is one trial applicant.
create function private.email_fingerprint(email text) returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(case when split_part(lower(email), '@', 2) in ('gmail.com', 'googlemail.com')
    then replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '') || '@gmail.com'
    else split_part(split_part(lower(email), '@', 1), '+', 1) || '@' || split_part(lower(email), '@', 2) end, 'UTF8')), 'hex') $$;

create function private.has_permission(perm text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_roles ur join public.role_permissions rp using (role_code) join public.profiles p on p.id = ur.user_id
    where ur.user_id = (select auth.uid()) and rp.permission_code = perm and p.status = 'active'
  ) and (coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2' or private.setting('admin_requires_mfa', 'true') = 'false') $$;

create function private.audit(p_action text, p_type text, p_id text, p_before jsonb, p_after jsonb, p_reason text) returns void
language sql security definer set search_path = '' as $$
  insert into public.administrator_audit_logs (actor_id, action, target_type, target_id, before, after, reason)
  values (auth.uid(), p_action, p_type, p_id, p_before, p_after, p_reason) $$;

-- The one place that decides what an account is entitled to.
create function private.entitlement(uid uuid) returns table (plan_id uuid, source text, ends_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select x.plan_id, x.source, x.ends_at from (
    select s.plan_id, 'subscription' as source, s.current_period_end as ends_at, 1 as rank from public.subscriptions s
      where s.user_id = uid and ((s.status = 'active' and (s.current_period_end > now() or s.source = 'provider' and s.current_period_end > now() - interval '2 days'))
        or (s.status = 'past_due' and s.grace_until > now()))
    union all
    select p.id, 'trial', t.ends_at, 2 from public.trial_records t cross join public.subscription_plans p
      where t.user_id = uid and p.is_trial and t.status = 'active' and t.ends_at > now()
  ) x join public.profiles pr on pr.id = uid and pr.status = 'active' order by x.rank limit 1 $$;
create function private.is_entitled(uid uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from private.entitlement(uid)) $$;

create function public.my_entitlement() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('source', e.source, 'ends_at', e.ends_at, 'plan', to_jsonb(p) - 'provider_price_id' - 'created_at' - 'updated_at',
    'products_used', (select count(*) from public.monitored_products m where m.user_id = auth.uid() and m.status = 'active'),
    'sms_used', (select count(*) from public.notification_deliveries d where d.user_id = auth.uid() and d.channel = 'sms' and d.template = 'price_alert'
       and d.status in ('sending', 'sent', 'delivered') and d.created_at >= date_trunc('month', now(), 'Australia/Sydney')))
  from private.entitlement(auth.uid()) e join public.subscription_plans p on p.id = e.plan_id $$;

create function private.on_new_user() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name) values (new.id, nullif(left(new.raw_user_meta_data ->> 'display_name', 80), ''));
  insert into public.notification_preferences (user_id) values (new.id);
  insert into public.terms_acceptances (user_id, kind, version, method)
    select new.id, d.kind, d.version, 'registration_checkbox' from public.legal_documents d
    where (d.kind = 'terms' and d.version = new.raw_user_meta_data ->> 'terms_version')
       or (d.kind = 'privacy' and d.version = new.raw_user_meta_data ->> 'privacy_version');
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function private.on_new_user();

create function public.current_legal_versions() returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(kind, version), '{}') from (
    select distinct on (kind) kind, version from public.legal_documents where status <> 'retired' and effective_at <= now() order by kind, effective_at desc) d $$;
create function public.accept_legal() returns void language sql security definer set search_path = '' as $$
  insert into public.terms_acceptances (user_id, kind, version, method)
  select auth.uid(), key, value, 'in_app_confirmation' from jsonb_each_text(public.current_legal_versions()) where auth.uid() is not null
  on conflict do nothing $$;
create function private.has_accepted(uid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from jsonb_each_text(public.current_legal_versions()) v where v.key in ('terms', 'privacy')
    and not exists (select 1 from public.terms_acceptances a where a.user_id = uid and a.kind = v.key and a.version = v.value)) $$;

create function public.activate_trial() returns timestamptz language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); u record; days int; finish timestamptz;
begin
  select email, email_confirmed_at into u from auth.users where id = uid;
  if uid is null or u.email is null then raise exception 'not_signed_in'; end if;
  if u.email_confirmed_at is null then raise exception 'email_not_verified'; end if;
  if not private.has_accepted(uid) then raise exception 'terms_not_accepted'; end if;
  if private.setting('trials_enabled', 'true') <> 'true' then raise exception 'trials_closed'; end if;
  if exists (select 1 from public.subscriptions where user_id = uid) then raise exception 'trial_already_used'; end if;
  days := (private.setting('trial_days', '30'))::text::int;
  insert into public.trial_records (user_id, email_hash, ends_at) values (uid, private.email_fingerprint(u.email), now() + make_interval(hours => days * 24))
  returning ends_at into finish;
  return finish;
exception when unique_violation then raise exception 'trial_already_used';
end $$;

-- Limits are enforced on the tables, so no code path can skip them.
create function private.guard_monitored_product() returns trigger language plpgsql security definer set search_path = '' as $$
declare p public.subscription_plans; used int;
begin
  if tg_op = 'UPDATE' and new.status = 'paused' then return new; end if;
  select sp.* into p from private.entitlement(new.user_id) e join public.subscription_plans sp on sp.id = e.plan_id;
  if p.id is null then raise exception 'no_active_plan'; end if;
  new.interval_minutes := greatest(new.interval_minutes, p.min_interval_minutes);
  if tg_op = 'INSERT' or old.status <> 'active' then
    perform pg_advisory_xact_lock(hashtext('monitored:' || new.user_id));
    select count(*) into used from public.monitored_products where user_id = new.user_id and status = 'active' and id <> new.id;
    if used >= p.max_products then raise exception 'limit_products'; end if;
  end if;
  return new;
end $$;
create trigger guard before insert or update of status, interval_minutes on public.monitored_products for each row execute function private.guard_monitored_product();

create function private.guard_monitored_listing() returns trigger language plpgsql security definer set search_path = '' as $$
declare cap int; used int;
begin
  select sp.max_listings_per_product into cap from public.monitored_products m cross join lateral private.entitlement(m.user_id) e
    join public.subscription_plans sp on sp.id = e.plan_id where m.id = new.monitored_product_id;
  if cap is null then raise exception 'no_active_plan'; end if;
  perform pg_advisory_xact_lock(hashtext('listings:' || new.monitored_product_id));
  select count(*) into used from public.monitored_listings where monitored_product_id = new.monitored_product_id;
  if used >= cap then raise exception 'limit_listings'; end if;
  return new;
end $$;
create trigger guard before insert on public.monitored_listings for each row execute function private.guard_monitored_listing();

create function private.guard_rule() returns trigger language plpgsql security definer set search_path = '' as $$
declare p public.subscription_plans;
begin
  if new.listing_id is not null and not exists (select 1 from public.monitored_listings where monitored_product_id = new.monitored_product_id and listing_id = new.listing_id)
    then raise exception 'listing_not_monitored'; end if;
  if tg_op = 'UPDATE' and new.status <> 'active' then return new; end if;
  select sp.* into p from public.monitored_products m cross join lateral private.entitlement(m.user_id) e
    join public.subscription_plans sp on sp.id = e.plan_id where m.id = new.monitored_product_id;
  if p.id is null then raise exception 'no_active_plan'; end if;
  if new.type in ('new_low', 'cheapest_retailer', 'discount_pct') and not 'advanced_rules' = any (p.features) then raise exception 'plan_advanced_rules'; end if;
  if 'sms' = any (new.channels) and p.sms_per_month = 0 then raise exception 'plan_sms'; end if;
  if tg_op = 'INSERT' and (select count(*) from public.monitoring_rules where monitored_product_id = new.monitored_product_id) >= 20 then raise exception 'limit_rules'; end if;
  if tg_op = 'UPDATE' and (new.threshold_cents, new.threshold_pct, new.type, new.scope, new.listing_id, new.baseline)
      is distinct from (old.threshold_cents, old.threshold_pct, old.type, old.scope, old.listing_id, old.baseline) then
    new.armed := true; new.last_triggered_at := null; new.last_triggered_cents := null;
  end if;
  return new;
end $$;
create trigger guard before insert or update of type, scope, listing_id, threshold_cents, threshold_pct, baseline, channels, status
  on public.monitoring_rules for each row execute function private.guard_rule();

create function public.request_preview(p_url text, p_variant text default '') returns uuid language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); pid uuid;
begin
  if not private.is_entitled(uid) then raise exception 'no_active_plan'; end if;
  if p_url !~* '^https?://[^/\s@]+\.[^/\s@]+' or char_length(p_url) > 2000 then raise exception 'bad_url'; end if;
  perform private.hit_rate_limit('preview:' || uid, 30, interval '1 hour');
  insert into public.url_previews (user_id, url, variant_key) values (uid, p_url, coalesce(p_variant, '')) returning id into pid;
  insert into public.monitoring_jobs (kind, preview_id, priority, max_attempts) values ('preview', pid, 0, 2);
  return pid;
end $$;

create function public.confirm_preview(p_preview uuid, p_name text, p_interval int, p_monitored uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); v public.url_previews; l public.product_listings; m uuid := p_monitored;
begin
  select * into v from public.url_previews where id = p_preview and user_id = uid for update;
  if v.id is null then raise exception 'not_found'; end if;
  if v.status <> 'ready' or v.listing_id is null then raise exception 'preview_not_ready'; end if;
  select * into l from public.product_listings where id = v.listing_id;
  if m is null then
    insert into public.monitored_products (user_id, product_id, name, interval_minutes)
    values (uid, l.product_id, left(coalesce(nullif(trim(p_name), ''), l.title, 'Product'), 200), greatest(coalesce(p_interval, 1440), 15)) returning id into m;
  elsif not exists (select 1 from public.monitored_products where id = m and user_id = uid) then raise exception 'not_found';
  end if;
  insert into public.monitored_listings (monitored_product_id, listing_id, start_cents) values (m, l.id, l.current_cents) on conflict do nothing;
  update public.product_listings set next_check_at = least(coalesce(next_check_at, 'infinity'), now() + interval '1 hour') where id = l.id;
  update public.url_previews set status = 'accepted' where id = v.id;
  return m;
end $$;

create function public.reject_preview(p_preview uuid, p_note text) returns void language plpgsql security definer set search_path = '' as $$
declare v public.url_previews;
begin
  update public.url_previews set status = 'rejected' where id = p_preview and user_id = auth.uid() and status = 'ready' returning * into v;
  if v.listing_id is not null then
    insert into public.product_match_reviews (listing_id, raised_by, origin, note) values (v.listing_id, auth.uid(), 'customer', left('Preview rejected. ' || coalesce(p_note, ''), 1000));
  end if;
end $$;

create function public.report_wrong_match(p_listing uuid, p_note text) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id where ml.listing_id = p_listing and m.user_id = auth.uid())
    then raise exception 'not_found'; end if;
  perform private.hit_rate_limit('match:' || auth.uid(), 20, interval '1 day');
  insert into public.product_match_reviews (listing_id, raised_by, origin, note) values (p_listing, auth.uid(), 'customer', left(p_note, 1000));
end $$;

-- Shared history. Returns no customer data, only confirmed prices, within the plan's history window.
create function public.product_history(p_product uuid, p_days int default 365)
returns table (listing_id uuid, retailer text, day date, min_cents int, max_cents int, close_cents int, currency text)
language sql stable security definer set search_path = '' as $$
  select a.listing_id, r.name, a.day, a.min_cents, a.max_cents, a.close_cents, a.currency
  from private.entitlement(auth.uid()) e join public.subscription_plans p on p.id = e.plan_id
  join public.product_listings l on l.product_id = p_product and l.match_status in ('matched', 'confirmed')
  join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.allow_shared_history
  join public.retailers r on r.id = l.retailer_id join public.price_history_aggregates a on a.listing_id = l.id
  where a.day >= current_date - least(greatest(p_days, 1), p.history_days) order by a.day, r.name $$;

create function public.product_stats(p_product uuid) returns table (
  days int, low_cents int, low_at timestamptz, high_cents int, mean_cents int, median_cents int, volatility_pct numeric, observations bigint, retailers bigint, first_at timestamptz, last_at timestamptz)
language sql stable security definer set search_path = '' as $$
  with cap as (select p.history_days from private.entitlement(auth.uid()) e join public.subscription_plans p on p.id = e.plan_id),
  obs as (select o.amount_cents as c, o.observed_at as t, o.listing_id from public.price_observations o join public.product_listings l on l.id = o.listing_id
    join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.allow_shared_history
    where l.product_id = p_product and l.match_status in ('matched', 'confirmed') and o.status = 'confirmed' and o.currency = 'AUD')
  select w.d, min(c)::int, (array_agg(t order by c, t desc))[1], max(c)::int, round(avg(c))::int, (percentile_cont(0.5) within group (order by c))::int,
    round((coalesce(stddev_pop(c), 0) / nullif(avg(c), 0) * 100)::numeric, 1), count(*), count(distinct listing_id), min(t), max(t)
  from (values (7), (30), (90), (180), (365)) w(d) cross join cap join obs on obs.t >= now() - make_interval(days => w.d)
  where w.d <= cap.history_days group by w.d order by w.d $$;

create function public.search_products(q text) returns table (id uuid, name text, brand text, model text, image_url text, retailers bigint, best_cents int, last_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select p.id, p.name, p.brand, p.model, p.image_url, count(l.id), min(l.current_cents) filter (where l.stock <> 'out_of_stock' and l.currency = 'AUD')::int, max(l.last_confirmed_at)
  from public.products p join public.product_listings l on l.product_id = p.id and l.match_status in ('matched', 'confirmed') and l.last_confirmed_at is not null
  join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.allow_shared_history
  where private.is_entitled(auth.uid()) and char_length(trim(q)) >= 2
    and (p.name operator(extensions.%>) q or p.name ilike '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%' or p.model ilike q || '%')
  group by p.id order by extensions.word_similarity(q, p.name) desc limit 30 $$;

create function public.request_phone_code(p_phone text) returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); code text; ev uuid; r public.phone_verifications;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if p_phone !~ '^\+614\d{8}$' then raise exception 'bad_phone'; end if;
  perform private.hit_rate_limit('phone:' || uid, 5, interval '1 day');
  perform private.hit_rate_limit('phone:' || p_phone, 5, interval '1 day');
  select * into r from public.phone_verifications where user_id = uid;
  code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 1000000)::text, 6, '0');
  insert into public.phone_verifications (user_id, phone_e164, code_hash, expires_at)
  values (uid, p_phone, encode(sha256(convert_to(uid || code, 'UTF8')), 'hex'), now() + interval '10 minutes')
  on conflict (user_id) do update set phone_e164 = excluded.phone_e164, code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, sent_count = public.phone_verifications.sent_count + 1;
  insert into public.notification_deliveries (user_id, channel, template, data) values (uid, 'sms', 'phone_code', jsonb_build_object('to', p_phone, 'code', code));
end $$;
create function public.confirm_phone_code(p_code text) returns boolean language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); r public.phone_verifications;
begin
  update public.phone_verifications set attempts = attempts + 1 where user_id = uid returning * into r;
  if r.user_id is null or r.expires_at < now() or r.attempts > 5 or r.code_hash <> encode(sha256(convert_to(uid || trim(p_code), 'UTF8')), 'hex') then return false; end if;
  -- A number moves to whoever proves they hold it now.
  update public.profiles set phone_e164 = null, phone_verified_at = null where phone_e164 = r.phone_e164 and id <> uid;
  update public.profiles set phone_e164 = r.phone_e164, phone_verified_at = now() where id = uid;
  delete from public.phone_verifications where user_id = uid;
  return true;
end $$;
create function public.set_consent(p_purpose text, p_granted boolean, p_wording text) returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_purpose = 'sms_alerts' and p_granted and not exists (select 1 from public.profiles where id = auth.uid() and phone_verified_at is not null) then raise exception 'phone_not_verified'; end if;
  insert into public.privacy_consents (user_id, purpose, granted, wording, method) values (auth.uid(), p_purpose, p_granted, left(p_wording, 1000), 'account_settings');
  if p_purpose = 'sms_alerts' then update public.notification_preferences set sms_alerts = p_granted where user_id = auth.uid(); end if;
end $$;

create function public.export_my_data() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('exported_at', now(), 'email', (select email from auth.users where id = auth.uid()),
    'profile', (select to_jsonb(p) from public.profiles p where id = auth.uid()),
    'preferences', (select to_jsonb(n) from public.notification_preferences n where user_id = auth.uid()),
    'consents', (select coalesce(jsonb_agg(to_jsonb(c)), '[]') from public.privacy_consents c where user_id = auth.uid()),
    'acceptances', (select coalesce(jsonb_agg(to_jsonb(c)), '[]') from public.terms_acceptances c where user_id = auth.uid()),
    'monitored_products', (select coalesce(jsonb_agg(to_jsonb(m) || jsonb_build_object('rules', (select coalesce(jsonb_agg(to_jsonb(r)), '[]') from public.monitoring_rules r where r.monitored_product_id = m.id),
       'urls', (select coalesce(jsonb_agg(l.url), '[]') from public.monitored_listings ml join public.product_listings l on l.id = ml.listing_id where ml.monitored_product_id = m.id))), '[]') from public.monitored_products m where user_id = auth.uid()),
    'alerts', (select coalesce(jsonb_agg(to_jsonb(a)), '[]') from public.alerts a where user_id = auth.uid()),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from public.subscriptions s where user_id = auth.uid()),
    'invoices', (select coalesce(jsonb_agg(to_jsonb(i)), '[]') from public.invoices i where user_id = auth.uid()),
    'support_requests', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from public.support_requests s where user_id = auth.uid())) $$;
create function public.delete_my_account() returns void language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  if exists (select 1 from public.subscriptions where user_id = uid and source = 'provider' and status in ('active', 'past_due') and not cancel_at_period_end) then raise exception 'cancel_subscription_first'; end if;
  if exists (select 1 from public.user_roles where user_id = uid) then raise exception 'administrator_account'; end if;
  insert into public.security_events (kind, detail) values ('account_deleted', '{}');
  delete from auth.users where id = uid;
end $$;

-- Worker side. Not callable through the API.
create function private.enqueue_due_checks(max_rows int) returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if private.setting('monitoring_enabled', 'true') <> 'true' then return 0; end if;
  with due as (
    select l.id, l.retailer_id, w.watchers, w.priority_plan, l.last_status from public.product_listings l
    join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access in ('allowed', 'unreviewed') and (ap.blocked_until is null or ap.blocked_until < now())
    join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled
    cross join lateral (select count(*) as watchers, bool_or('priority' = any (sp.features)) as priority_plan from public.monitored_listings ml
      join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' cross join lateral private.entitlement(m.user_id) e
      join public.subscription_plans sp on sp.id = e.plan_id where ml.listing_id = l.id) w
    where l.next_check_at <= now() and w.watchers > 0
      and not exists (select 1 from public.monitoring_jobs j where j.listing_id = l.id and j.status in ('queued', 'running'))
    order by l.next_check_at limit max_rows)
  insert into public.monitoring_jobs (kind, listing_id, retailer_id, priority)
  select case when d.last_status = 'price_changed_unexpectedly' then 'recheck' else 'monitor' end, d.id, d.retailer_id,
    case when d.last_status = 'price_changed_unexpectedly' then 10 else 100 - least(d.watchers, 20) - case when d.priority_plan then 20 else 0 end end from due d
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Takes one job, keeping to each retailer's concurrency and spacing.
create function private.claim_job(worker text, lease_seconds int) returns setof public.monitoring_jobs language plpgsql security definer set search_path = '' as $$
declare j public.monitoring_jobs; begin
  perform pg_advisory_xact_lock(hashtext('claim_job'));
  if (select count(*) from public.monitoring_jobs where status = 'running') >= (private.setting('max_concurrent_jobs', '10'))::text::int then return; end if;
  select q.* into j from public.monitoring_jobs q left join public.retailer_access_policies ap on ap.retailer_id = q.retailer_id
  where q.status = 'queued' and q.run_at <= now() and (ap.retailer_id is null or (
    (ap.last_request_at is null or ap.last_request_at < now() - make_interval(secs => ap.min_delay_seconds)) and (ap.blocked_until is null or ap.blocked_until < now())
    and (select count(*) from public.monitoring_jobs r where r.retailer_id = q.retailer_id and r.status = 'running') < ap.max_concurrency))
  order by q.priority, q.run_at for update of q skip locked limit 1;
  if j.id is null then return; end if;
  update public.retailer_access_policies set last_request_at = now() where retailer_id = j.retailer_id;
  return query update public.monitoring_jobs set status = 'running', attempts = attempts + 1, locked_by = worker, locked_until = now() + make_interval(secs => lease_seconds)
    where id = j.id returning *;
end $$;

create function private.recover_jobs() returns int language plpgsql security definer set search_path = '' as $$
declare n int; begin
  update public.monitoring_jobs set status = case when attempts >= max_attempts then 'dead' else 'queued' end::public.job_status, locked_by = null, locked_until = null,
    last_error = 'worker stopped responding', finished_at = case when attempts >= max_attempts then now() end
  where status = 'running' and locked_until < now();
  get diagnostics n = row_count;
  update public.url_previews v set status = 'failed', result = '{"reason":"worker_unavailable"}', finished_at = now()
    where v.status = 'pending' and exists (select 1 from public.monitoring_jobs j where j.preview_id = v.id and j.status = 'dead');
  return n;
end $$;

create function private.notify(p_user uuid, p_category text, p_title text, p_body text, p_link text, p_key text, p_template text, p_data jsonb, p_channels text[]) returns uuid
language plpgsql security definer set search_path = '' as $$
declare ev uuid; begin
  insert into public.notification_events (user_id, category, title, body, link, dedupe_key) values (p_user, p_category, p_title, p_body, p_link, p_key)
  on conflict (dedupe_key) do nothing returning id into ev;
  if ev is not null then
    insert into public.notification_deliveries (event_id, user_id, channel, template, data) select ev, p_user, c, p_template, p_data from unnest(p_channels) c where c in ('email', 'sms');
  end if;
  return ev;
end $$;

create function private.daily_maintenance() returns void language plpgsql security definer set search_path = '' as $$
declare t record; begin
  for t in select * from public.trial_records where status = 'active' and user_id is not null loop
    if t.ends_at <= now() then
      update public.trial_records set status = 'expired' where id = t.id;
      perform private.notify(t.user_id, 'account', 'Your free trial has ended', 'Monitoring is paused. Nothing has been charged. Choose a plan to continue.', '/subscription', 'trial_end:' || t.id, 'trial_ended', '{}', '{email}');
    elsif t.ends_at <= now() + interval '1 day' and t.reminded_1d_at is null then
      update public.trial_records set reminded_1d_at = now(), reminded_7d_at = coalesce(reminded_7d_at, now()) where id = t.id;
      perform private.notify(t.user_id, 'account', 'Your free trial ends tomorrow', 'You will not be charged unless you choose a plan.', '/subscription', 'trial_1d:' || t.id, 'trial_ending', jsonb_build_object('ends_at', t.ends_at), '{email}');
    elsif t.ends_at <= now() + interval '7 days' and t.reminded_7d_at is null then
      update public.trial_records set reminded_7d_at = now() where id = t.id;
      perform private.notify(t.user_id, 'account', 'Your free trial ends in 7 days', 'You will not be charged unless you choose a plan.', '/subscription', 'trial_7d:' || t.id, 'trial_ending', jsonb_build_object('ends_at', t.ends_at), '{email}');
    end if;
  end loop;
  update public.subscriptions set status = 'expired' where source = 'admin_grant' and status = 'active' and current_period_end < now();
  delete from public.extraction_diagnostics where created_at < now() - interval '30 days';
  delete from public.monitoring_jobs where status in ('succeeded', 'cancelled') and finished_at < now() - interval '14 days';
  delete from public.monitoring_jobs where status in ('failed', 'dead') and finished_at < now() - interval '60 days';
  delete from public.url_previews where created_at < now() - interval '7 days';
  delete from public.phone_verifications where expires_at < now() - interval '1 day';
  delete from private.rate_limits where window_start < now() - interval '2 days';
  delete from public.price_observations where amount_cents is null and observed_at < now() - interval '90 days';
end $$;
