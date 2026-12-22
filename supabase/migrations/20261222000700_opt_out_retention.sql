-- Opting out without signing in, renewed acceptance, reviewed stores only, fuller export, and end dates.

-- Migration 400 may be applied after 600 on a new project, so make sure this grant stands.
grant execute on function private.check_request() to anon, authenticated, service_role;

insert into public.system_settings (key, value, description) values
 ('business_name', '""', 'Legal name shown in every message to customers'), ('business_contact', '""', 'Contact details shown in every message to customers'),
 ('reviewed_stores_only', 'false', 'Check only stores whose terms a person has reviewed and allowed');

alter table public.notification_preferences add column email_reminders boolean not null default true, add column unsubscribe_token uuid not null default gen_random_uuid();
create unique index on public.notification_preferences (unsubscribe_token);
grant update (email_reminders) on public.notification_preferences to authenticated;
alter table public.privacy_consents drop constraint privacy_consents_purpose_check;
alter table public.privacy_consents add constraint privacy_consents_purpose_check check (purpose in ('marketing_email', 'marketing_sms', 'sms_alerts', 'email_alerts', 'email_reminders'));

create function private.opt_out(uid uuid, p_kind text, p_method text) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.notification_preferences set email_alerts = email_alerts and p_kind <> 'email_alerts', email_reminders = email_reminders and p_kind <> 'email_reminders', sms_alerts = sms_alerts and p_kind <> 'sms_alerts' where user_id = uid;
  insert into public.privacy_consents (user_id, purpose, granted, wording, method) values (uid, p_kind, false, 'Opted out from a message', p_method);
end $$;
-- The token is random and private to one person, works signed out, and never expires.
create function public.unsubscribe(p_token uuid, p_kind text) returns boolean language plpgsql security definer set search_path = '' as $$
declare uid uuid;
begin
  if p_kind not in ('email_alerts', 'email_reminders', 'sms_alerts') then return false; end if;
  select user_id into uid from public.notification_preferences where unsubscribe_token = p_token;
  if uid is null then return false; end if;
  perform private.opt_out(uid, p_kind, 'message_link');
  return true;
end $$;
grant execute on function public.unsubscribe(uuid, text) to anon, authenticated;
-- Called by the website when a customer replies STOP.
create function public.sms_opt_out(p_phone text) returns void language plpgsql security definer set search_path = '' as $$
declare p record;
begin
  for p in select id from public.profiles where phone_e164 = p_phone loop perform private.opt_out(p.id, 'sms_alerts', 'sms_reply'); end loop;
end $$;
revoke execute on function public.sms_opt_out(text) from public, anon, authenticated;
grant execute on function public.sms_opt_out(text) to service_role;

-- Documents whose current version must be accepted again before the customer continues.
create function public.legal_to_accept() returns text[] language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(d.kind order by d.kind), '{}') from jsonb_each_text(public.current_legal_versions()) v join public.legal_documents d on d.kind = v.key and d.version = v.value
  where auth.uid() is not null and d.requires_reacceptance and not exists (select 1 from public.terms_acceptances a where a.user_id = auth.uid() and a.kind = d.kind and a.version = d.version) $$;
grant execute on function public.legal_to_accept() to authenticated;

create function private.may_check(p_access text) returns boolean language sql stable security definer set search_path = '' as
$$ select p_access = 'allowed' or (p_access = 'unreviewed' and private.setting('reviewed_stores_only', 'false') <> 'true') $$;
create or replace function private.enqueue_due_checks(max_rows int) returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if private.setting('monitoring_enabled', 'true') <> 'true' then return 0; end if;
  with due as (
    select l.id, l.retailer_id, w.watchers, w.priority_plan, l.last_status from public.product_listings l
    join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and private.may_check(ap.access) and (ap.blocked_until is null or ap.blocked_until < now())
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

alter function public.export_my_data() rename to export_core;
alter function public.export_core() set schema private;
revoke execute on function private.export_core() from public, anon, authenticated;
create function public.export_my_data() returns jsonb language sql stable security definer set search_path = '' as $$
  select private.export_core() || jsonb_build_object(
    'roles', (select coalesce(jsonb_agg(role_code), '[]') from public.user_roles where user_id = auth.uid()),
    'trial', (select to_jsonb(t) - 'email_hash' from public.trial_records t where user_id = auth.uid()),
    'notifications', (select coalesce(jsonb_agg(to_jsonb(n)), '[]') from public.notification_events n where user_id = auth.uid()),
    'deliveries', (select coalesce(jsonb_agg(to_jsonb(d) - 'data'), '[]') from public.notification_deliveries d where user_id = auth.uid()),
    'previews', (select coalesce(jsonb_agg(to_jsonb(v)), '[]') from public.url_previews v where user_id = auth.uid()),
    'match_reports', (select coalesce(jsonb_agg(to_jsonb(r) - 'resolved_by'), '[]') from public.product_match_reviews r where raised_by = auth.uid()),
    'payment_events', (select coalesce(jsonb_agg(to_jsonb(e)), '[]') from public.payment_events e where user_id = auth.uid())) $$;
revoke execute on function public.export_my_data() from public, anon;
grant execute on function public.export_my_data() to authenticated;

-- What a person wrote goes with the account. The bare record stays, without a name.
create function private.clear_text() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.support_requests set subject = 'Removed', message = 'Removed with the account', resolution = null where user_id = old.id;
  update public.product_match_reviews set note = null where raised_by = old.id;
  return old;
end $$;
create trigger clear_text before delete on public.profiles for each row execute function private.clear_text();

create function private.apply_retention() returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.notification_events where created_at < now() - interval '13 months';
  delete from public.notification_deliveries where created_at < now() - interval '13 months';
  delete from public.alerts where created_at < now() - interval '13 months';
  delete from public.trial_records where user_id is null and ends_at < now() - interval '24 months';
  delete from public.security_events where created_at < now() - interval '24 months';
  delete from public.support_requests where status = 'resolved' and updated_at < now() - interval '24 months';
  delete from public.product_match_reviews where status <> 'open' and resolved_at < now() - interval '24 months';
  update public.notification_deliveries set data = '{}' where template = 'phone_code' and data <> '{}' and created_at < now() - interval '1 hour';
end $$;
revoke execute on function private.opt_out(uuid, text, text), private.may_check(text), private.clear_text(), private.apply_retention() from public, anon, authenticated;
grant execute on function private.opt_out(uuid, text, text), private.may_check(text), private.apply_retention() to service_role;
