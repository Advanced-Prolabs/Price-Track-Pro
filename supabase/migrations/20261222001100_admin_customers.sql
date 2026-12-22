-- Administration: access checks, customer accounts, trials, granted plans and support.
-- Every change below checks a permission, needs a reason, and writes an audit record in the same transaction.

create function private.require(perm text) returns void language plpgsql stable security definer set search_path = '' as $$
begin if not private.has_permission(perm) then raise exception 'forbidden' using errcode = '42501'; end if; end $$;
create function private.reason(r text) returns text language plpgsql immutable set search_path = '' as $$
begin if char_length(trim(coalesce(r, ''))) < 3 then raise exception 'reason_required'; end if; return left(trim(r), 500); end $$;
-- An administrator cannot act on their own account, and only the owner may act on another administrator.
create function private.guard_target(uid uuid) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.profiles where id = uid) then raise exception 'not_found'; end if;
  if uid = auth.uid() then raise exception 'own_account'; end if;
  if exists (select 1 from public.user_roles where user_id = uid) and not private.has_permission('security.write') then raise exception 'administrator_protected'; end if;
end $$;
create function private.mask_email(e text) returns text language sql immutable set search_path = '' as
$$ select left(e, 1) || '•••@' || split_part(e, '@', 2) $$;

-- Personal details are served only by functions that record who looked. The earlier policies also let
-- administrators read these tables directly, which left no trace.
do $$ declare t text; begin
  foreach t in array array['terms_acceptances', 'privacy_consents', 'monitored_products', 'notification_preferences', 'alerts', 'notification_events', 'notification_deliveries'] loop
    execute format('alter policy own_read on public.%I using (user_id = (select auth.uid()))', t);
  end loop;
end $$;
alter policy own_read on public.profiles using (id = (select auth.uid()));
alter policy own_read on public.monitored_listings using (private.owns_monitor(monitored_product_id));
alter policy own_read on public.monitoring_rules using (private.owns_monitor(monitored_product_id));

create function public.service_status() returns jsonb language sql stable security definer set search_path = '' as
$$ select jsonb_build_object('maintenance', private.setting('maintenance_mode', 'false') = 'true') $$;

create function public.admin_me() returns jsonb language sql stable security definer set search_path = '' as $$
  select case when count(*) = 0 then null else jsonb_build_object(
    'roles', jsonb_agg(r.name order by r.name),
    'permissions', (select coalesce(jsonb_agg(code order by code), '[]') from public.permissions where private.has_permission(code)),
    'needs_second_step', coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' and private.setting('admin_requires_mfa', 'true') <> 'false') end
  from public.user_roles ur join public.roles r on r.code = ur.role_code where ur.user_id = auth.uid() $$;

create function public.admin_customers(p_query text default '', p_status text default '', p_plan text default '', p_page int default 1) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare q text := lower(trim(coalesce(p_query, ''))); out jsonb;
begin
  perform private.require('customers.read');
  with base as (
    select p.id, p.display_name, p.status, p.created_at, u.email, u.email_confirmed_at is not null as verified, t.status as trial_status, t.ends_at as trial_ends_at,
      s.status as subscription_status, s.source, s.current_period_end, sp.name as plan, case when s.id is not null then sp.code when t.status = 'active' and t.ends_at > now() then 'trial' else 'none' end as plan_code
    from public.profiles p join auth.users u on u.id = p.id left join public.trial_records t on t.user_id = p.id
    left join lateral (select * from public.subscriptions x where x.user_id = p.id and x.status in ('active', 'past_due') limit 1) s on true
    left join public.subscription_plans sp on sp.id = s.plan_id
    where (q = '' or strpos(lower(u.email), q) > 0 or strpos(lower(coalesce(p.display_name, '')), q) > 0 or p.id::text = q)
  ), hit as (
    select * from base where (coalesce(p_status, '') = '' or status::text = p_status or p_status = 'unverified' and not verified or p_status = 'past_due' and subscription_status = 'past_due')
      and (coalesce(p_plan, '') = '' or plan_code = p_plan)
  )
  select jsonb_build_object('total', (select count(*) from hit), 'rows', coalesce((select jsonb_agg(to_jsonb(r)) from (
    select h.id, h.display_name, private.mask_email(h.email) as email, h.verified, h.status, h.created_at, h.trial_status, h.trial_ends_at, h.subscription_status, h.source, h.current_period_end, h.plan,
      (select count(*) from public.monitored_products m where m.user_id = h.id) as products
    from hit h order by h.created_at desc, h.id limit 50 offset 50 * (greatest(coalesce(p_page, 1), 1) - 1)) r), '[]')) into out;
  -- The search text may itself be personal, so only the fact of the search is kept.
  if q <> '' then perform private.audit('customer.search', 'user', null, null, jsonb_build_object('results', out -> 'total'), null); end if;
  return out;
end $$;

create function public.admin_customer(p_user uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare out jsonb;
begin
  perform private.require('customers.read');
  if not exists (select 1 from public.profiles where id = p_user) then return null; end if;
  if not exists (select 1 from public.administrator_audit_logs where target_type = 'user' and target_id = p_user::text and action = 'customer.view' and actor_id = auth.uid() and created_at > now() - interval '15 minutes')
    then perform private.audit('customer.view', 'user', p_user::text, null, null, null); end if;
  select jsonb_build_object(
    'profile', to_jsonb(p), 'email', u.email, 'verified_at', u.email_confirmed_at, 'last_sign_in_at', u.last_sign_in_at,
    'two_step', exists (select 1 from auth.mfa_factors f where f.user_id = p_user and f.status = 'verified'),
    'roles', (select coalesce(jsonb_agg(r.name), '[]') from public.user_roles ur join public.roles r on r.code = ur.role_code where ur.user_id = p_user),
    'preferences', (select to_jsonb(n) from public.notification_preferences n where n.user_id = p_user),
    'trial', (select to_jsonb(t) - 'email_hash' from public.trial_records t where t.user_id = p_user),
    'entitlement', (select jsonb_build_object('source', e.source, 'ends_at', e.ends_at, 'plan', sp.name, 'max_products', sp.max_products) from private.entitlement(p_user) e join public.subscription_plans sp on sp.id = e.plan_id),
    'subscriptions', (select coalesce(jsonb_agg(to_jsonb(s) - 'provider_customer_id' || jsonb_build_object('plan', sp.name) order by s.created_at desc), '[]') from public.subscriptions s join public.subscription_plans sp on sp.id = s.plan_id where s.user_id = p_user),
    'invoices', case when private.has_permission('billing.read') then (select coalesce(jsonb_agg(to_jsonb(i) order by i.issued_at desc), '[]') from public.invoices i where i.user_id = p_user) end,
    'products', (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'name', m.name, 'status', m.status, 'product_id', m.product_id, 'interval_minutes', m.interval_minutes, 'created_at', m.created_at,
        'rules', (select count(*) from public.monitoring_rules r where r.monitored_product_id = m.id),
        'stores', (select coalesce(jsonb_agg(jsonb_build_object('retailer', rt.name, 'cents', l.current_cents, 'status', l.last_status)), '[]') from public.monitored_listings ml join public.product_listings l on l.id = ml.listing_id join public.retailers rt on rt.id = l.retailer_id where ml.monitored_product_id = m.id)) order by m.created_at desc), '[]')
      from public.monitored_products m where m.user_id = p_user),
    'alerts', (select coalesce(jsonb_agg(to_jsonb(a)), '[]') from (select a.id, a.rule_type, a.price_cents, a.previous_cents, a.created_at, m.name as product,
        (select coalesce(jsonb_agg(d.channel || ': ' || d.status), '[]') from public.notification_events e join public.notification_deliveries d on d.event_id = e.id where e.alert_id = a.id) as deliveries
      from public.alerts a left join public.monitored_products m on m.id = a.monitored_product_id where a.user_id = p_user order by a.created_at desc limit 50) a),
    'support', case when private.has_permission('support.read') then (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'category', s.category, 'subject', s.subject, 'status', s.status, 'created_at', s.created_at) order by s.created_at desc), '[]') from public.support_requests s where s.user_id = p_user) end,
    'acceptances', (select coalesce(jsonb_agg(jsonb_build_object('kind', a.kind, 'version', a.version, 'method', a.method, 'accepted_at', a.accepted_at) order by a.accepted_at desc), '[]') from public.terms_acceptances a where a.user_id = p_user),
    'consents', (select coalesce(jsonb_agg(to_jsonb(c)), '[]') from (select distinct on (purpose) purpose, granted, wording, method, created_at from public.privacy_consents where user_id = p_user order by purpose, created_at desc) c),
    'history', (select coalesce(jsonb_agg(to_jsonb(h)), '[]') from (select action, reason, created_at from public.administrator_audit_logs where target_type = 'user' and target_id = p_user::text and action not in ('customer.view', 'customer.search') order by id desc limit 30) h)
  ) into out from public.profiles p join auth.users u on u.id = p.id where p.id = p_user;
  return out;
end $$;

create function public.admin_set_account_status(p_user uuid, p_status text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare was public.account_status; why text;
begin
  perform private.require('customers.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  if p_status is null or p_status not in ('active', 'suspended') then raise exception 'bad_input'; end if;
  select status into was from public.profiles where id = p_user for update;
  if was::text = p_status then raise exception 'no_change'; end if;
  update public.profiles set status = p_status::public.account_status, status_reason = case when p_status = 'suspended' then why end where id = p_user;
  perform private.audit(case p_status when 'suspended' then 'customer.suspend' else 'customer.reinstate' end, 'user', p_user::text, jsonb_build_object('status', was), jsonb_build_object('status', p_status), why);
  perform private.notify(p_user, 'service', case p_status when 'suspended' then 'Your account is suspended' else 'Your account is active again' end,
    case p_status when 'suspended' then 'Price checks and alerts have stopped. Contact support if you think this is a mistake.' else 'Price checks and alerts will start again.' end, '/support', 'account_status:' || gen_random_uuid(), 'notice', '{}', '{email}');
end $$;

-- Returns the address so the website can send the ordinary reset link. Nobody here ever sees or sets a password.
create function public.admin_reset_access(p_user uuid, p_action text, p_reason text) returns text language plpgsql security definer set search_path = '' as $$
declare why text; addr text;
begin
  perform private.require(case when p_action = 'remove_two_step' then 'security.write' else 'customers.write' end);
  why := private.reason(p_reason); perform private.guard_target(p_user);
  if p_action is null or p_action not in ('password_link', 'sign_out', 'remove_two_step') then raise exception 'bad_input'; end if;
  if p_action = 'remove_two_step' then
    delete from auth.mfa_factors where user_id = p_user;
    insert into public.security_events (user_id, kind, severity, detail) values (p_user, 'two_step_removed_by_admin', 'warning', '{}');
    perform private.notify(p_user, 'account', 'Two-step sign-in was turned off', 'Our support team turned this off after a request on your account. If that was not you, change your password and contact support now.', '/settings', 'two_step:' || gen_random_uuid(), 'notice', '{}', '{email}');
  end if;
  if p_action in ('sign_out', 'remove_two_step') then delete from auth.sessions where user_id = p_user; end if;
  if p_action = 'password_link' then perform private.hit_rate_limit('admin_reset:' || p_user, 5, interval '1 day'); select email into addr from auth.users where id = p_user; end if;
  perform private.audit('customer.' || p_action, 'user', p_user::text, null, null, why);
  return addr;
end $$;

create function public.admin_trial(p_user uuid, p_action text, p_days int, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; t public.trial_records; n public.trial_records; h text;
begin
  perform private.require('customers.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  if p_action in ('grant', 'extend') and (p_days is null or p_days not between 1 and 365) then raise exception 'bad_days'; end if;
  select * into t from public.trial_records where user_id = p_user for update;
  if p_action = 'grant' then
    if t.id is not null then raise exception 'trial_exists'; end if;
    select private.email_fingerprint(email) into h from auth.users where id = p_user and email_confirmed_at is not null;
    if h is null then raise exception 'email_not_verified'; end if;
    -- A closed account may have used this address. A live one may not be displaced.
    insert into public.trial_records as r (user_id, email_hash, ends_at) values (p_user, h, now() + make_interval(hours => p_days * 24))
      on conflict (email_hash) do update set user_id = excluded.user_id, status = 'active', started_at = now(), ends_at = excluded.ends_at, reminded_7d_at = null, reminded_1d_at = null where r.user_id is null returning * into n;
    if n.id is null then raise exception 'trial_other_account'; end if;
  else
    if t.id is null then raise exception 'no_trial'; end if;
    if p_action = 'extend' then
      if t.status = 'revoked' then raise exception 'trial_revoked'; end if;
      update public.trial_records set ends_at = greatest(ends_at, now()) + make_interval(hours => p_days * 24), status = case when status = 'suspended' then status else 'active' end, reminded_7d_at = null, reminded_1d_at = null where id = t.id returning * into n;
    elsif p_action = 'suspend' and t.status = 'active' then update public.trial_records set status = 'suspended' where id = t.id returning * into n;
    elsif p_action = 'resume' and t.status in ('suspended', 'revoked') then update public.trial_records set status = case when ends_at > now() then 'active' else 'expired' end::public.trial_status where id = t.id returning * into n;
    elsif p_action = 'revoke' and t.status in ('active', 'suspended') then update public.trial_records set status = 'revoked' where id = t.id returning * into n;
    else raise exception 'no_change'; end if;
  end if;
  perform private.audit('trial.' || p_action, 'user', p_user::text, case when t.id is not null then jsonb_build_object('status', t.status, 'ends_at', t.ends_at) end, jsonb_build_object('status', n.status, 'ends_at', n.ends_at), why);
end $$;

create function public.admin_grant_plan(p_user uuid, p_plan uuid, p_until timestamptz, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; s public.subscriptions; pl public.subscription_plans;
begin
  perform private.require('billing.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  select * into pl from public.subscription_plans where id = p_plan and not is_trial;
  if pl.id is null then raise exception 'not_found'; end if;
  if p_until is null or p_until <= now() or p_until > now() + interval '3 years' then raise exception 'bad_date'; end if;
  select * into s from public.subscriptions where user_id = p_user and status in ('active', 'past_due') for update;
  if s.source = 'provider' then raise exception 'has_paid_plan'; end if;
  if s.id is null then insert into public.subscriptions (user_id, plan_id, status, source, current_period_start, current_period_end) values (p_user, pl.id, 'active', 'admin_grant', now(), p_until);
  else update public.subscriptions set plan_id = pl.id, current_period_end = p_until where id = s.id; end if;
  perform private.audit('plan.grant', 'user', p_user::text, case when s.id is not null then jsonb_build_object('plan_id', s.plan_id, 'until', s.current_period_end) end, jsonb_build_object('plan_id', pl.id, 'plan', pl.code, 'until', p_until), why);
end $$;
create function public.admin_end_grant(p_user uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; s public.subscriptions;
begin
  perform private.require('billing.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  update public.subscriptions set status = 'cancelled', cancelled_at = now() where user_id = p_user and source = 'admin_grant' and status = 'active' returning * into s;
  if s.id is null then raise exception 'no_grant'; end if;
  perform private.audit('plan.end_grant', 'user', p_user::text, jsonb_build_object('plan_id', s.plan_id, 'until', s.current_period_end), null, why);
end $$;

create function public.admin_update_support(p_id uuid, p_status text, p_take boolean, p_answer text) returns void language plpgsql security definer set search_path = '' as $$
declare r public.support_requests; a text := nullif(trim(coalesce(p_answer, '')), '');
begin
  perform private.require('support.write');
  if p_status is null or p_status not in ('open', 'in_progress', 'resolved') or char_length(a) > 5000 then raise exception 'bad_input'; end if;
  select * into r from public.support_requests where id = p_id for update;
  if r.id is null then raise exception 'not_found'; end if;
  if p_status = 'resolved' and a is null and r.resolution is null then raise exception 'answer_required'; end if;
  update public.support_requests set status = p_status, assigned_to = case when p_take then auth.uid() else assigned_to end, resolution = coalesce(a, resolution) where id = p_id;
  perform private.audit('support.update', 'support_request', p_id::text, jsonb_build_object('status', r.status, 'assigned_to', r.assigned_to), jsonb_build_object('status', p_status, 'assigned_to', case when p_take then auth.uid() else r.assigned_to end, 'answered', a is distinct from r.resolution and a is not null), null);
  if a is not null and a is distinct from r.resolution and r.user_id is not null then
    perform private.notify(r.user_id, 'service', left('We answered: ' || r.subject, 200), a, '/support', 'support:' || gen_random_uuid(), 'notice', '{}', '{email}');
  end if;
end $$;

grant execute on function public.service_status() to anon, authenticated;
grant execute on function public.admin_me(), public.admin_customers(text, text, text, int), public.admin_customer(uuid), public.admin_set_account_status(uuid, text, text), public.admin_reset_access(uuid, text, text),
  public.admin_trial(uuid, text, int, text), public.admin_grant_plan(uuid, uuid, timestamptz, text), public.admin_end_grant(uuid, text), public.admin_update_support(uuid, text, boolean, text) to authenticated;
