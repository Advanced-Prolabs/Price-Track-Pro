-- Owner controls: account access, end dates, saved errors, a record of data changes, and price retrieval errors.

-- Accounts -----------------------------------------------------------------------------------------------------------
-- When this passes, the account keeps its data and can sign in, but has no plan or trial to use.
alter table public.profiles add column access_ends_at timestamptz;

-- The owner uses the app without a plan, trial or payment. This row holds the limits that the ordinary checks read. It is
-- never sold, granted or listed. Store rules, spacing between requests and two-step sign-in still apply to the owner.
insert into public.subscription_plans (code, name, description, price_cents, max_products, max_listings_per_product, min_interval_minutes, sms_per_month, history_days, features, is_public, sort_order)
values ('owner', 'Owner', 'Free use for the owner of the service', 0, 1000000, 1000, 15, 1000000, 36500, '{comparison,advanced_rules,priority}', false, 99);
alter policy admin_plans_read on public.subscription_plans using (code <> 'owner' and (select private.has_permission('billing.read')));
create or replace function public.admin_plans() returns setof public.subscription_plans language plpgsql stable security definer set search_path = '' as $$
begin if not (private.has_permission('billing.read') or private.has_permission('customers.read')) then raise exception 'forbidden' using errcode = '42501'; end if;
  return query select * from public.subscription_plans where code <> 'owner' order by sort_order, price_cents; end $$;
create function private.guard_owner_plan() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'subscription_plans' then raise exception 'owner_plan'; end if;
  if exists (select 1 from public.subscription_plans where id = new.plan_id and code = 'owner') then raise exception 'owner_plan'; end if;
  return new;
end $$;
create trigger guard_owner_plan before update or delete on public.subscription_plans for each row when (old.code = 'owner') execute function private.guard_owner_plan();
create trigger guard_owner_plan before insert or update of plan_id on public.subscriptions for each row execute function private.guard_owner_plan();
create trigger guard_owner_plan before insert on public.billing_agreements for each row execute function private.guard_owner_plan();

create or replace function private.entitlement(uid uuid) returns table (plan_id uuid, source text, ends_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select x.plan_id, x.source, least(x.ends_at, pr.access_ends_at) from (
    select o.id as plan_id, 'owner' as source, '2999-12-31'::timestamptz as ends_at, 0 as rank from public.subscription_plans o
      where o.code = 'owner' and exists (select 1 from public.user_roles r where r.user_id = uid and r.role_code = 'super_admin')
    union all
    select s.plan_id, 'subscription', s.current_period_end, 1 from public.subscriptions s
      where s.user_id = uid and ((s.status = 'active' and (s.current_period_end > now() or s.source = 'provider' and s.current_period_end > now() - interval '2 days'))
        or (s.status = 'past_due' and s.grace_until > now()))
    union all
    select p.id, 'trial', t.ends_at, 2 from public.trial_records t cross join public.subscription_plans p
      where t.user_id = uid and p.is_trial and t.status = 'active' and t.ends_at > now()
  ) x join public.profiles pr on pr.id = uid and pr.status = 'active' and (pr.access_ends_at is null or pr.access_ends_at > now()) order by x.rank limit 1 $$;

-- Nobody may pay for a plan that an end date would stop them using.
create function private.guard_agreement() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.profiles where id = new.user_id and access_ends_at is not null) then raise exception 'account_not_active'; end if;
  return new;
end $$;
create trigger guard_agreement before insert on public.billing_agreements for each row execute function private.guard_agreement();

-- One place for every change to how a person gets in. Nobody can act on their own account (guard_target), so the
-- last super administrator can never be locked out from here. Staff never see or choose a password.
create function public.admin_account_access(p_user uuid, p_action text, p_value text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; u auth.users; pr public.profiles; t public.trial_records; at timestamptz; was jsonb; now_is jsonb; addr text;
begin
  if p_action is null or p_action not in ('new_password', 'require_two_step', 'stop_requiring_two_step', 'lock', 'unlock', 'end_date', 'trial_end', 'confirm_email', 'change_email', 'rename') then raise exception 'bad_input'; end if;
  perform private.require(case when p_action in ('new_password', 'end_date', 'trial_end', 'rename') then 'customers.write' else 'security.write' end);
  why := private.reason(p_reason); perform private.guard_target(p_user);
  select * into u from auth.users where id = p_user for update; select * into pr from public.profiles where id = p_user for update;
  if p_action = 'new_password' then
    update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}') || '{"temporary_password": true}' where id = p_user;
    delete from auth.sessions where user_id = p_user;
    perform private.notify(p_user, 'account', 'Choose a new password', 'Our support team asked for a new password on your account. You will choose one the next time you sign in.', '/login', 'new_password:' || gen_random_uuid(), 'notice', '{}', '{email}');
  elsif p_action in ('require_two_step', 'stop_requiring_two_step') then
    was := jsonb_build_object('two_step_required', coalesce(u.raw_app_meta_data -> 'two_step_required' = 'true', false)); now_is := jsonb_build_object('two_step_required', p_action = 'require_two_step');
    if was = now_is then raise exception 'no_change'; end if;
    update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}') - 'two_step_required' || case when p_action = 'require_two_step' then now_is else '{}' end where id = p_user;
  elsif p_action in ('lock', 'unlock') then
    was := jsonb_build_object('locked', coalesce(u.banned_until > now(), false)); now_is := jsonb_build_object('locked', p_action = 'lock');
    if was = now_is then raise exception 'no_change'; end if;
    update auth.users set banned_until = case when p_action = 'lock' then now() + interval '100 years' end where id = p_user;
    if p_action = 'lock' then delete from auth.sessions where user_id = p_user; end if;
    insert into public.security_events (user_id, kind, severity, detail) values (p_user, 'account_' || p_action || 'ed', 'warning', '{}');
  elsif p_action = 'end_date' then
    if exists (select 1 from public.user_roles where user_id = p_user) then raise exception 'administrator_account'; end if;
    at := nullif(p_value, '')::timestamptz; if at < now() - interval '1 minute' or at > now() + interval '20 years' then raise exception 'bad_date'; end if;
    if at is not distinct from pr.access_ends_at then raise exception 'no_change'; end if;
    was := jsonb_build_object('access_ends_at', pr.access_ends_at); now_is := jsonb_build_object('access_ends_at', at);
    update public.profiles set access_ends_at = at where id = p_user;
  elsif p_action = 'trial_end' then
    select * into t from public.trial_records where user_id = p_user for update;
    at := nullif(p_value, '')::timestamptz;
    if t.id is null then raise exception 'no_trial'; elsif t.status in ('revoked', 'suspended') then raise exception 'trial_revoked'; elsif at is null or at < now() or at > now() + interval '2 years' then raise exception 'bad_date'; end if;
    was := jsonb_build_object('ends_at', t.ends_at, 'status', t.status); now_is := jsonb_build_object('ends_at', at, 'status', case when t.status = 'expired' then 'active' else t.status::text end);
    update public.trial_records set ends_at = at, status = case when t.status = 'expired' then 'active' else t.status end, reminded_7d_at = null, reminded_1d_at = null where id = t.id;
  elsif p_action = 'confirm_email' then
    if u.email_confirmed_at is not null then raise exception 'no_change'; end if;
    update auth.users set email_confirmed_at = now(), confirmation_token = '' where id = p_user;
  elsif p_action = 'change_email' then
    addr := lower(trim(coalesce(p_value, ''))); if addr !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(addr) > 254 then raise exception 'bad_email'; end if;
    if addr = u.email then raise exception 'no_change'; end if; if exists (select 1 from auth.users where lower(email) = addr) then raise exception 'email_taken'; end if;
    update auth.users set email = addr, email_confirmed_at = coalesce(email_confirmed_at, now()), confirmation_token = '', recovery_token = '', email_change = '', email_change_token_new = '', email_change_token_current = '' where id = p_user;
    delete from auth.one_time_tokens where user_id = p_user;
    update auth.identities set identity_data = identity_data || jsonb_build_object('email', addr), updated_at = now() where user_id = p_user and provider = 'email';
    delete from auth.sessions where user_id = p_user;
    was := jsonb_build_object('email', private.mask_email(u.email)); now_is := jsonb_build_object('email', private.mask_email(addr));
    perform private.notify(p_user, 'account', 'Your email address was changed', 'Our support team changed the address you sign in with to this one. If you did not ask for this, contact support now.', '/settings', 'email_change:' || gen_random_uuid(), 'notice', '{}', '{email}');
  else
    if char_length(trim(coalesce(p_value, ''))) > 80 then raise exception 'bad_input'; end if;
    update public.profiles set display_name = nullif(trim(p_value), '') where id = p_user;
  end if;
  perform private.audit('customer.' || p_action, 'user', p_user::text, was, now_is, why);
exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then raise exception 'bad_input';
end $$;

-- Cannot be undone, so the address has to be typed in full. Invoices stay without the name, as when a customer deletes their own account.
create function public.admin_delete_customer(p_user uuid, p_email text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('security.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  if exists (select 1 from public.user_roles where user_id = p_user) then raise exception 'administrator_account'; end if;
  if not exists (select 1 from auth.users where id = p_user and lower(email) = lower(trim(coalesce(p_email, '')))) then raise exception 'email_mismatch'; end if;
  if exists (select 1 from public.subscriptions where user_id = p_user and source = 'provider' and status in ('active', 'past_due')) then raise exception 'cancel_plan_first'; end if;
  perform private.audit('customer.delete', 'user', p_user::text, null, null, why);
  delete from auth.users where id = p_user;
end $$;

create function public.admin_tracked_product(p_id uuid, p_action text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; m public.monitored_products;
begin
  perform private.require('customers.write'); why := private.reason(p_reason); select * into m from public.monitored_products where id = p_id for update;
  if m.id is null then raise exception 'not_found'; end if; perform private.guard_target(m.user_id);
  if p_action = 'remove' then delete from public.monitored_products where id = p_id;
  elsif p_action in ('pause', 'resume') then
    if (m.status = 'paused') = (p_action = 'pause') then raise exception 'no_change'; end if;
    update public.monitored_products set status = case p_action when 'pause' then 'paused' else 'active' end where id = p_id;
  else raise exception 'bad_input'; end if;
  perform private.audit('customer.product_' || p_action, 'user', m.user_id::text, jsonb_build_object('status', m.status), jsonb_build_object('product', m.product_id), why);
end $$;

-- What the customer page shows besides admin_customer, which records the view.
create function public.admin_customer_access(p_user uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('customers.read');
  return (select jsonb_build_object('locked', coalesce(u.banned_until > now(), false), 'new_password', coalesce(u.raw_app_meta_data -> 'temporary_password' = 'true', false), 'two_step_required', coalesce(u.raw_app_meta_data -> 'two_step_required' = 'true', false),
    'sessions', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from (select created_at, coalesce(refreshed_at at time zone 'UTC', updated_at, created_at) as last_used_at, left(user_agent, 300) as device, aal = 'aal2' as two_step from auth.sessions where user_id = p_user and (not_after is null or not_after > now()) order by 2 desc limit 10) s),
    'sign_ins', (select coalesce(jsonb_agg(to_jsonb(a)), '[]') from (select payload ->> 'action' as action, created_at from auth.audit_log_entries where payload ->> 'actor_id' = p_user::text and payload ->> 'action' <> 'token_refreshed' and payload ->> 'action' <> 'token_revoked' order by created_at desc limit 15) a))
    from auth.users u where u.id = p_user);
end $$;

-- As before, but the hourly limit on new links and the daily limit on match reports don't hold the owner back.
create or replace function private.hit_rate_limit(bucket_name text, max_hits int, win interval) returns void
language plpgsql security definer set search_path = '' as $$
declare w timestamptz := to_timestamp(floor(extract(epoch from now()) / extract(epoch from win)) * extract(epoch from win)); n int;
begin
  if (bucket_name like 'preview:%' or bucket_name like 'match:%') and exists (select 1 from public.user_roles where user_id = auth.uid() and role_code = 'super_admin') then return; end if;
  insert into private.rate_limits as r values (bucket_name, w, 1)
  on conflict (bucket, window_start) do update set hits = r.hits + 1 returning hits into n;
  if n > max_hits then raise exception 'rate_limited' using errcode = 'P0001'; end if;
end $$;

-- Saved errors ---------------------------------------------------------------------------------------------------------
create table public.app_logs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  source text not null check (source in ('website', 'tracker')),
  level text not null check (level in ('warn', 'error')),
  message text not null,
  place text,
  version text,
  detail jsonb not null default '{}'
);
create index on public.app_logs (at desc);
alter table public.app_logs enable row level security;
revoke all on public.app_logs from anon, authenticated, service_role;
grant select on public.app_logs to authenticated;
grant insert, select on public.app_logs to service_role;
create policy staff_read on public.app_logs for select to authenticated using ((select private.has_permission('system.read')));

create function private.scrub(t text) returns text language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(regexp_replace(regexp_replace(t, '[^\s"''<>=]+@[^\s"''<>]+', '[email]', 'g'), '\m(eyJ|sk_|rk_|pk_|sb_|whsec_|re_|AC|SK)[A-Za-z0-9_\-.]{12,}', '[secret]', 'g'), '\?[^\s"'']+', '?…', 'g'), '\+?\d[\d ()-]{8,}\d', '[number]', 'g') $$;
-- Whatever writes here, personal details and keys are taken out, long rows are cut, and a burst is dropped.
create function private.tidy_log() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.app_logs where at > now() - interval '1 minute') >= 100 then return null; end if;
  new.message := left(private.scrub(new.message), 1000); new.place := left(private.scrub(new.place), 200); new.version := left(new.version, 40);
  new.detail := (select coalesce(jsonb_object_agg(left(k, 40), left(private.scrub(v), 300)), '{}') from (select * from jsonb_each_text(case when jsonb_typeof(new.detail) = 'object' then new.detail else '{}' end) limit 12) e(k, v));
  return new;
end $$;
create trigger tidy_log before insert on public.app_logs for each row execute function private.tidy_log();

-- Which version of each part has run, and when it was first and last seen.
create table public.app_releases (
  source text not null check (source in ('website', 'tracker')), version text not null check (char_length(version) between 1 and 40),
  first_seen_at timestamptz not null default now(), last_seen_at timestamptz not null default now(), primary key (source, version)
);
alter table public.app_releases enable row level security;
revoke all on public.app_releases from anon, authenticated, service_role;
grant select on public.app_releases to authenticated;
grant insert, update, select on public.app_releases to service_role;
create policy staff_read on public.app_releases for select to authenticated using ((select private.has_permission('system.read')));

-- Data changes ---------------------------------------------------------------------------------------------------------
-- Every change to accounts, money and settings, from the website, the tracker or someone working in the database directly.
create table public.database_changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  table_name text not null, row_id text, operation text not null, changes jsonb not null default '{}', actor_id uuid, db_role text not null
);
create index on public.database_changes (at desc);
create index on public.database_changes (table_name, id desc);
alter table public.database_changes enable row level security;
revoke all on public.database_changes from anon, authenticated, service_role;
grant select on public.database_changes to authenticated, service_role;
create policy staff_read on public.database_changes for select to authenticated using ((select private.has_permission('security.read')));

create function private.log_change() returns trigger language plpgsql security definer set search_path = '' as $$
declare o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) else '{}' end; n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) else '{}' end; r jsonb; c jsonb;
  -- Housekeeping columns that change on every check, and columns whose values are personal or secret.
  skip text[] := '{updated_at,synced_at,last_request_at,last_success_at,last_failure_at,last_failure_reason,reminded_7d_at,reminded_1d_at}'; hide text[] := '{display_name,phone_e164,email_hash,provider_customer_id,status_reason,provider_subscription_id}';
begin
  r := case when tg_op = 'DELETE' then o else n end;
  select coalesce(jsonb_object_agg(k, case when k = any (hide) then '"hidden"' when tg_op = 'UPDATE' then jsonb_build_array(o -> k, n -> k) else r -> k end), '{}') into c
    from jsonb_object_keys(r) k where not k = any (skip) and (tg_op <> 'UPDATE' or o -> k is distinct from n -> k) and (tg_op = 'UPDATE' or r -> k <> 'null');
  if tg_op = 'UPDATE' and c = '{}' then return null; end if;
  insert into public.database_changes (table_name, row_id, operation, changes, actor_id, db_role)
  values (tg_table_name, coalesce(r ->> 'user_id' || coalesce(':' || (r ->> 'role_code'), ''), r ->> 'retailer_id', r ->> 'key', r ->> 'kind' || ' ' || (r ->> 'version'), r ->> 'id'), lower(tg_op), c, auth.uid(), coalesce(nullif(current_setting('role', true), 'none'), session_user));
  return null;
end $$;
do $$ declare t text; begin
  foreach t in array array['profiles', 'user_roles', 'subscriptions', 'trial_records', 'subscription_plans', 'coupons', 'system_settings', 'feature_flags', 'retailer_access_policies', 'retailer_adapters', 'business_profile', 'legal_documents'] loop
    execute format('create trigger log_change after insert or update or delete on public.%I for each row execute function private.log_change()', t);
  end loop;
end $$;

-- As before, and now clears old log rows too.
create or replace function private.daily_maintenance() returns void language plpgsql security definer set search_path = '' as $$
declare t record; begin
  for t in select * from public.trial_records where status = 'active' and user_id is not null
    and not exists (select 1 from public.user_roles r where r.user_id = trial_records.user_id and r.role_code = 'super_admin') loop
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
  delete from public.app_logs where at < now() - interval '90 days';
  delete from public.database_changes where at < now() - interval '13 months';
end $$;

create function public.admin_sign_ins(p_page int default 1) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('security.read');
  return jsonb_build_object('total', (select count(*) from auth.audit_log_entries where payload ->> 'action' not in ('token_refreshed', 'token_revoked')), 'rows', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (
    select a.created_at as at, a.payload ->> 'action' as action, p.id as user_id, case when a.payload ->> 'actor_username' like '%@%' then private.mask_email(a.payload ->> 'actor_username') else a.payload ->> 'actor_username' end as who
    from auth.audit_log_entries a left join public.profiles p on p.id::text = a.payload ->> 'actor_id' where a.payload ->> 'action' not in ('token_refreshed', 'token_revoked') order by a.created_at desc limit 50 offset 50 * (greatest(coalesce(p_page, 1), 1) - 1)) x));
end $$;

create function public.admin_database_activity() returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare slow jsonb;
begin
  perform private.require('system.read');
  begin
    execute $q$ select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select left(regexp_replace(query, '\s+', ' ', 'g'), 300) as query, calls, round(mean_exec_time::numeric, 1) as mean_ms, round(total_exec_time::numeric) as total_ms, rows
      from extensions.pg_stat_statements s join pg_catalog.pg_database d on d.oid = s.dbid and d.datname = current_database() where calls >= 5 and query !~* '^\s*(begin|commit|rollback|set|show|discard|create|alter|copy|vacuum|grant|revoke|do)\M' order by mean_exec_time desc limit 15) x $q$ into slow;
  exception when others then slow := null; end;
  return jsonb_build_object('slow', slow,
    'running', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select usename as role, state, round(extract(epoch from now() - query_start)) as seconds, wait_event_type as waiting_for, left(private.scrub(regexp_replace(regexp_replace(query, '''[^'']*''', '''…''', 'g'), '\s+', ' ', 'g')), 200) as query from pg_catalog.pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend' and state <> 'idle' and query_start < now() - interval '5 seconds' order by query_start limit 20) x),
    'connections', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select coalesce(usename, 'system') as role, count(*) as n, count(*) filter (where state = 'active') as active from pg_catalog.pg_stat_activity where datname = current_database() group by 1 order by 2 desc) x),
    'cache_hit', (select round(100.0 * sum(blks_hit) / nullif(sum(blks_hit + blks_read), 0), 1) from pg_catalog.pg_stat_database where datname = current_database()), 'deadlocks', (select deadlocks from pg_catalog.pg_stat_database where datname = current_database()),
    'rolled_back', (select round(100.0 * xact_rollback / nullif(xact_commit + xact_rollback, 0), 1) from pg_catalog.pg_stat_database where datname = current_database()), 'since', (select stats_reset from pg_catalog.pg_stat_database where datname = current_database()),
    'tables', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select relname as name, n_live_tup as rows, n_dead_tup as dead, pg_total_relation_size(relid) as bytes, greatest(last_vacuum, last_autovacuum) as cleaned_at from pg_catalog.pg_stat_user_tables where schemaname = 'public' order by pg_total_relation_size(relid) desc limit 20) x));
end $$;

-- Price retrieval errors -------------------------------------------------------------------------------------------------
create index on public.monitoring_jobs (finished_at desc) where status in ('failed', 'dead');
create function public.admin_price_errors(p_days int default 7, p_retailer uuid default null, p_reason text default '', p_page int default 1) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare d int := least(greatest(coalesce(p_days, 7), 1), 60);
begin
  perform private.require('operations.read');
  return (with e as materialized (select j.id, j.kind, j.listing_id, j.retailer_id, j.attempts, j.finished_at, coalesce(nullif(split_part(j.last_error, ':', 1), ''), 'unknown') as reason from public.monitoring_jobs j where j.status in ('failed', 'dead') and j.finished_at > now() - make_interval(days => d)),
    hit as (select * from e where (p_retailer is null or retailer_id = p_retailer) and (coalesce(p_reason, '') = '' or reason = p_reason))
    select jsonb_build_object('total', (select count(*) from hit), 'pages', (select count(distinct listing_id) from hit),
      'still_failing', (select count(distinct h.listing_id) from hit h join public.product_listings l on l.id = h.listing_id where l.last_confirmed_at is null or l.last_confirmed_at < h.finished_at),
      'by_reason', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select reason, count(*) as n from e where p_retailer is null or retailer_id = p_retailer group by 1 order by 2 desc) x),
      'by_store', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select r.id, r.name, count(*) as n, count(distinct e.listing_id) as pages, mode() within group (order by e.reason) as main_reason, max(e.finished_at) as last_at, (select sum(m.runs) from public.extraction_metrics m where m.retailer_id = r.id and m.day > current_date - d) as runs
        from e join public.retailers r on r.id = e.retailer_id group by r.id order by 3 desc limit 50) x),
      'rows', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select h.id, h.kind, h.reason, h.attempts, h.finished_at, h.listing_id, l.title, l.product_id, coalesce(l.url, g.url) as url, r.id as retailer_id, r.name as retailer, g.http_status, coalesce(l.last_confirmed_at > h.finished_at, false) as recovered,
          (select count(*) from public.monitored_listings ml where ml.listing_id = h.listing_id) as watchers
        from hit h left join public.product_listings l on l.id = h.listing_id left join public.retailers r on r.id = h.retailer_id left join lateral (select url, http_status from public.extraction_diagnostics x where x.job_id = h.id order by created_at desc limit 1) g on true
        order by h.finished_at desc limit 50 offset 50 * (greatest(coalesce(p_page, 1), 1) - 1)) x)));
end $$;

-- Search across everything the person's role may see. Customers' addresses stay masked, and the search is recorded without its text.
create function public.admin_search(p_query text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare q text := lower(trim(coalesce(p_query, ''))); out jsonb := '[]'; part jsonb;
begin
  if not (private.has_permission('customers.read') or private.has_permission('operations.read') or private.has_permission('billing.read')) then raise exception 'forbidden' using errcode = '42501'; end if;
  if char_length(q) < 2 then return out; end if;
  if private.has_permission('customers.read') then
    select coalesce(jsonb_agg(to_jsonb(x)), '[]') into part from (select 'Customer' as kind, '/admin/customers/' || p.id as href, coalesce(p.display_name, private.mask_email(u.email)) as name, private.mask_email(u.email) as note from public.profiles p join auth.users u on u.id = p.id
      where strpos(lower(u.email), q) > 0 or strpos(lower(coalesce(p.display_name, '')), q) > 0 or p.id::text = q order by p.created_at desc limit 8) x;
    out := out || part; perform private.audit('customer.search', 'user', null, null, jsonb_build_object('results', jsonb_array_length(part)), null);
  end if;
  if private.has_permission('operations.read') then
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Product' as kind, '/admin/products/' || p.id as href, p.name, concat_ws(' ', p.brand, p.model) as note from public.products p where strpos(lower(p.name), q) > 0 or strpos(lower(coalesce(p.model, '')), q) > 0 or p.id::text = q order by p.created_at desc limit 8) x);
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Store' as kind, '/admin/retailers/' || r.id as href, r.name, r.homepage as note from public.retailers r where strpos(lower(r.name), q) > 0 or strpos(lower(coalesce(r.homepage, '')), q) > 0 or r.id::text = q order by r.name limit 8) x);
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Store page' as kind, case when l.product_id is not null then '/admin/products/' || l.product_id else '/admin/retailers/' || l.retailer_id end as href, coalesce(l.title, l.url) as name, l.url as note from public.product_listings l where strpos(lower(l.url), q) > 0 or l.id::text = q limit 8) x);
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Job' as kind, '/admin/jobs/' || j.id as href, j.id::text as name, j.status::text as note from public.monitoring_jobs j where j.id::text = q) x);
  end if;
  if private.has_permission('billing.read') then
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Invoice' as kind, '/admin/billing?q=' || i.number as href, i.number as name, i.status as note from public.invoices i where strpos(lower(coalesce(i.number, '')), q) > 0 order by i.issued_at desc limit 8) x);
    out := out || (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select 'Coupon' as kind, '/admin/subscriptions' as href, c.code as name, case when c.active then 'Active' else 'Stopped' end as note from public.coupons c where strpos(lower(c.code), q) > 0 limit 8) x);
  end if;
  return out;
end $$;

grant execute on function public.admin_account_access(uuid, text, text, text), public.admin_delete_customer(uuid, text, text), public.admin_tracked_product(uuid, text, text), public.admin_customer_access(uuid), public.admin_sign_ins(int), public.admin_database_activity(),
  public.admin_price_errors(int, uuid, text, int), public.admin_search(text) to authenticated;
revoke execute on function private.guard_agreement(), private.guard_owner_plan(), private.scrub(text), private.tidy_log(), private.log_change() from public, anon, authenticated;
grant execute on function private.entitlement(uuid), private.daily_maintenance() to service_role;
notify pgrst, 'reload schema';
