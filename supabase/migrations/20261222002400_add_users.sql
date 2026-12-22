-- Two-step sign-in as each administrator's own choice, adding people by hand, setting a password for them, and letting an account use the app without a plan.

-- Two-step sign-in ------------------------------------------------------------------------------------------------------
-- Each administrator chooses. Whoever has turned it on must still finish it, in every request. The owner can require it for all.
update public.system_settings set value = 'false', description = 'Every administrator must use two-step sign-in. When this is off, each one chooses' where key = 'admin_requires_mfa';
create function private.second_step_done() returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2' or private.setting('admin_requires_mfa', 'true') = 'false'
    and not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified') $$;
create or replace function private.has_permission(perm text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.user_roles ur join public.role_permissions rp using (role_code) join public.profiles p on p.id = ur.user_id
    where ur.user_id = (select auth.uid()) and rp.permission_code = perm and p.status = 'active'
  ) and private.second_step_done() $$;
create or replace function public.admin_me() returns jsonb language sql stable security definer set search_path = '' as $$
  select case when count(*) = 0 then null else jsonb_build_object(
    'roles', jsonb_agg(r.name order by r.name),
    'permissions', (select coalesce(jsonb_agg(code order by code), '[]') from public.permissions where private.has_permission(code)),
    'needs_second_step', not private.second_step_done()) end
  from public.user_roles ur join public.roles r on r.code = ur.role_code where ur.user_id = auth.uid() $$;

create or replace function public.admin_set_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  if not (private.has_permission('system.write') or p_key in ('trials_enabled', 'trial_days', 'payment_grace_days', 'renewal_reminder_days') and private.has_permission('billing.write')
    or p_key in ('monitoring_enabled', 'max_concurrent_jobs', 'global_min_interval_minutes') and private.has_permission('operations.write')) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_key = 'admin_requires_mfa' then perform private.require('security.write'); end if;
  why := private.reason(p_reason);
  select value into o from public.system_settings where key = p_key for update;
  if p_key is null or p_key not in ('trials_enabled', 'trial_days', 'monitoring_enabled', 'maintenance_mode', 'max_concurrent_jobs', 'global_min_interval_minutes', 'payment_grace_days', 'renewal_reminder_days', 'admin_requires_mfa') or o is null then raise exception 'setting_locked'; end if;
  if p_key in ('trials_enabled', 'monitoring_enabled', 'maintenance_mode', 'admin_requires_mfa') then
    if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,6}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'trial_days' and n not between 1 and 90 or p_key in ('payment_grace_days', 'renewal_reminder_days') and n not between 1 and 30 or p_key = 'max_concurrent_jobs' and n not between 1 and 200 or p_key = 'global_min_interval_minutes' and n not between 15 and 10080 then raise exception 'bad_input'; end if;
  end if;
  if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;

-- The sign-in service makes these changes, so the audit record names the account and leaves the actor to it.
create function private.audit_two_step() returns trigger language plpgsql security definer set search_path = '' as $$
declare uid uuid := case when tg_op = 'DELETE' then old.user_id else new.user_id end; was boolean := tg_op <> 'INSERT' and old.status = 'verified'; is_on boolean := tg_op <> 'DELETE' and new.status = 'verified';
begin
  if was <> is_on and exists (select 1 from public.user_roles where user_id = uid) then
    insert into public.administrator_audit_logs (actor_id, action, target_type, target_id, before, after, reason)
    values (coalesce(auth.uid(), uid), 'administrator.two_step', 'user', uid::text, jsonb_build_object('on', was), jsonb_build_object('on', is_on), 'Recorded automatically');
  end if;
  return null;
end $$;
create trigger audit_two_step after insert or update of status or delete on auth.mfa_factors for each row execute function private.audit_two_step();

-- Plans -----------------------------------------------------------------------------------------------------------------
-- An exempt account uses the same unlimited row as the owner, but gains no role and no access to the admin area.
alter table public.profiles add column plan_exempt boolean not null default false;

create or replace function private.entitlement(uid uuid) returns table (plan_id uuid, source text, ends_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select x.plan_id, x.source, least(x.ends_at, pr.access_ends_at) from (
    select o.id as plan_id, 'owner' as source, '2999-12-31'::timestamptz as ends_at, 0 as rank from public.subscription_plans o
      where o.code = 'owner' and exists (select 1 from public.user_roles r where r.user_id = uid and r.role_code = 'super_admin')
    union all
    select o.id, 'exempt', '2999-12-31'::timestamptz, 1 from public.subscription_plans o where o.code = 'owner' and exists (select 1 from public.profiles f where f.id = uid and f.plan_exempt)
    union all
    select s.plan_id, 'subscription', s.current_period_end, 2 from public.subscriptions s
      where s.user_id = uid and ((s.status = 'active' and (s.current_period_end > now() or s.source = 'provider' and s.current_period_end > now() - interval '2 days'))
        or (s.status = 'past_due' and s.grace_until > now()))
    union all
    select p.id, 'trial', t.ends_at, 3 from public.trial_records t cross join public.subscription_plans p
      where t.user_id = uid and p.is_trial and t.status = 'active' and t.ends_at > now()
  ) x join public.profiles pr on pr.id = uid and pr.status = 'active' and (pr.access_ends_at is null or pr.access_ends_at > now()) order by x.rank limit 1 $$;

create or replace function private.daily_maintenance() returns void language plpgsql security definer set search_path = '' as $$
declare t record; begin
  for t in select * from public.trial_records where status = 'active' and user_id is not null
    and not exists (select 1 from public.user_roles r where r.user_id = trial_records.user_id and r.role_code = 'super_admin')
    and not exists (select 1 from public.profiles f where f.id = trial_records.user_id and f.plan_exempt) loop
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

-- Nobody may pay for a plan they don't need, or that an end date would stop them using.
create or replace function private.guard_agreement() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.profiles where id = new.user_id and (access_ends_at is not null or plan_exempt)) then raise exception 'account_not_active'; end if;
  return new;
end $$;

-- Losing the owner role can leave more products running than the person's own plan allows.
create function private.on_role_removed() returns trigger language plpgsql security definer set search_path = '' as $$
begin if exists (select 1 from public.profiles where id = old.user_id) then perform private.fit_to_plan(old.user_id); end if; return null; end $$;
create trigger fit_to_plan after delete on public.user_roles for each row execute function private.on_role_removed();

create function public.admin_set_plan_exemption(p_user uuid, p_exempt boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; was boolean;
begin
  perform private.require('billing.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  if p_exempt is null then raise exception 'bad_input'; end if;
  select plan_exempt into was from public.profiles where id = p_user for update;
  if was = p_exempt then raise exception 'no_change'; end if;
  if p_exempt and exists (select 1 from public.subscriptions where user_id = p_user and source = 'provider' and status in ('active', 'past_due')) then raise exception 'cancel_plan_first'; end if;
  update public.profiles set plan_exempt = p_exempt where id = p_user;
  if not p_exempt then perform private.fit_to_plan(p_user); end if;
  perform private.audit('plan.exemption', 'user', p_user::text, jsonb_build_object('exempt', was), jsonb_build_object('exempt', p_exempt), why);
end $$;

-- Same length rule as registration. The sign-in service reads at most 72 bytes.
create function private.password_hash(p text) returns text language plpgsql volatile set search_path = '' as $$
begin
  if p is null or char_length(p) < 10 or octet_length(p) > 72 then raise exception 'bad_password'; end if;
  return extensions.crypt(p, extensions.gen_salt('bf', 10));
end $$;

-- The password is stored only as a hash and never reaches the audit log.
create function public.admin_set_password(p_user uuid, p_password text, p_must_change boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('security.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  update auth.users set encrypted_password = private.password_hash(p_password), recovery_token = '', updated_at = now() where id = p_user;
  -- A second step, because changing a password clears the mark.
  update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}') - 'temporary_password' || case when p_must_change is not false then '{"temporary_password": true}'::jsonb else '{}' end where id = p_user;
  delete from auth.one_time_tokens where user_id = p_user and token_type = 'recovery_token';
  delete from auth.sessions where user_id = p_user;
  perform private.notify(p_user, 'account', 'Your password was changed', 'Our support team set a new password on your account. If you did not ask for this, contact support now.', '/settings', 'set_password:' || gen_random_uuid(), 'notice', '{}', '{email}');
  perform private.audit('customer.set_password', 'user', p_user::text, null, jsonb_build_object('must_change', p_must_change is not false), why);
end $$;

-- Makes a confirmed account. The person accepts the terms themselves at the first sign-in.
create function public.admin_create_user(p_email text, p_name text, p_password text, p_must_change boolean, p_access text, p_plan uuid, p_until timestamptz, p_days int, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; addr text := lower(trim(coalesce(p_email, ''))); uid uuid := gen_random_uuid(); hash text;
begin
  perform private.require('security.write'); why := private.reason(p_reason);
  if addr !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' or char_length(addr) > 254 then raise exception 'bad_email'; end if;
  if char_length(trim(coalesce(p_name, ''))) > 80 or p_access is null or p_access not in ('none', 'trial', 'plan', 'exempt') then raise exception 'bad_input'; end if;
  if exists (select 1 from auth.users where lower(email) = addr) then raise exception 'email_taken'; end if;
  hash := private.password_hash(p_password);
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, recovery_token, email_change, email_change_token_new, email_change_token_current)
  values ('00000000-0000-0000-0000-000000000000', uid, 'authenticated', 'authenticated', addr, hash, now(),
    '{"provider": "email", "providers": ["email"]}'::jsonb || case when p_must_change is not false then '{"temporary_password": true}'::jsonb else '{}' end,
    jsonb_strip_nulls(jsonb_build_object('display_name', nullif(trim(p_name), ''), 'email_verified', true)), now(), now(), '', '', '', '', '');
  insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at) values (uid::text, uid, jsonb_build_object('sub', uid, 'email', addr, 'email_verified', true, 'phone_verified', false), 'email', now(), now());
  perform private.audit('customer.create', 'user', uid::text, null, jsonb_build_object('email', private.mask_email(addr), 'access', p_access, 'must_change_password', p_must_change is not false), why);
  if p_access = 'trial' then perform public.admin_trial(uid, 'grant', p_days, why);
  elsif p_access = 'plan' then perform public.admin_grant_plan(uid, p_plan, p_until, why);
  elsif p_access = 'exempt' then perform public.admin_set_plan_exemption(uid, true, why); end if;
  return uid;
exception when unique_violation then raise exception 'email_taken';
end $$;

-- An account made by hand hasn't accepted anything yet, so it is asked at the first sign-in.
create or replace function public.legal_to_accept() returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(d.kind order by d.kind), '{}') from jsonb_each_text(public.current_legal_versions()) v join public.legal_documents d on d.kind = v.key and d.version = v.value
  where auth.uid() is not null and not exists (select 1 from public.terms_acceptances a where a.user_id = auth.uid() and a.kind = d.kind and a.version = d.version)
    and (d.requires_reacceptance or d.kind in ('terms', 'privacy') and not exists (select 1 from public.terms_acceptances a where a.user_id = auth.uid() and a.kind = d.kind)) $$;

-- As before, and says who needs no plan.
create or replace function public.admin_customers(p_query text default '', p_status text default '', p_plan text default '', p_page int default 1) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare q text := lower(trim(coalesce(p_query, ''))); out jsonb;
begin
  perform private.require('customers.read');
  with base as (
    select p.id, p.display_name, p.status, p.created_at, u.email, u.email_confirmed_at is not null as verified, t.status as trial_status, t.ends_at as trial_ends_at,
      s.status as subscription_status, s.source, s.current_period_end, sp.name as plan, case when exists (select 1 from public.user_roles r where r.user_id = p.id and r.role_code = 'super_admin') then 'owner' when p.plan_exempt then 'exempt' when s.id is not null then sp.code when t.status = 'active' and t.ends_at > now() then 'trial' else 'none' end as plan_code
    from public.profiles p join auth.users u on u.id = p.id left join public.trial_records t on t.user_id = p.id
    left join lateral (select * from public.subscriptions x where x.user_id = p.id and x.status in ('active', 'past_due') limit 1) s on true
    left join public.subscription_plans sp on sp.id = s.plan_id
    where (q = '' or strpos(lower(u.email), q) > 0 or strpos(lower(coalesce(p.display_name, '')), q) > 0 or p.id::text = q)
  ), hit as (
    select * from base where (coalesce(p_status, '') = '' or status::text = p_status or p_status = 'unverified' and not verified or p_status = 'past_due' and subscription_status = 'past_due')
      and (coalesce(p_plan, '') = '' or plan_code = p_plan)
  )
  select jsonb_build_object('total', (select count(*) from hit), 'rows', coalesce((select jsonb_agg(to_jsonb(r)) from (
    select h.id, h.display_name, private.mask_email(h.email) as email, h.verified, h.status, h.created_at, h.trial_status, h.trial_ends_at, h.subscription_status, h.source, h.current_period_end, h.plan, h.plan_code,
      (select count(*) from public.monitored_products m where m.user_id = h.id) as products
    from hit h order by h.created_at desc, h.id limit 50 offset 50 * (greatest(coalesce(p_page, 1), 1) - 1)) r), '[]')) into out;
  -- The search text may itself be personal, so only the fact of the search is kept.
  if q <> '' then perform private.audit('customer.search', 'user', null, null, jsonb_build_object('results', out -> 'total'), null); end if;
  return out;
end $$;

revoke execute on function private.password_hash(text), private.on_role_removed(), private.audit_two_step() from public, anon, authenticated;
grant execute on function private.second_step_done() to authenticated, service_role;
grant execute on function public.admin_set_plan_exemption(uuid, boolean, text), public.admin_set_password(uuid, text, boolean, text), public.admin_create_user(text, text, text, boolean, text, uuid, timestamptz, int, text) to authenticated;
notify pgrst, 'reload schema';
