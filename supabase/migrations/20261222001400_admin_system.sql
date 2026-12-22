-- Administration: roles, settings, health, legal versions and the privacy incident log.
create function public.admin_system_health() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('system.read');
  return jsonb_build_object(
    'database', jsonb_build_object('bytes', pg_database_size(current_database()), 'version', current_setting('server_version'), 'connections', (select count(*) from pg_catalog.pg_stat_activity where datname = current_database()), 'max_connections', current_setting('max_connections')::int,
      'tables', (select jsonb_agg(to_jsonb(x)) from (select relname as name, pg_total_relation_size(relid) as bytes from pg_catalog.pg_stat_user_tables where schemaname = 'public' order by 2 desc limit 6) x)),
    'queue', jsonb_build_object('ready', (select count(*) from public.monitoring_jobs where status = 'queued' and run_at <= now()), 'running', (select count(*) from public.monitoring_jobs where status = 'running'), 'stuck', (select count(*) from public.monitoring_jobs where status = 'running' and locked_until < now() - interval '2 minutes'),
      'oldest_ready_at', (select min(run_at) from public.monitoring_jobs where status = 'queued' and run_at <= now()), 'dead_24h', (select count(*) from public.monitoring_jobs where status = 'dead' and finished_at > now() - interval '1 day')),
    'scheduler', jsonb_build_object('enabled', private.setting('monitoring_enabled', 'true') = 'true', 'last_queued_at', (select max(created_at) from public.monitoring_jobs where kind <> 'preview'),
      -- Pages that somebody tracks, that may be checked, and that are more than ten minutes late.
      'overdue', (select count(*) from public.product_listings l join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access in ('allowed', 'unreviewed') and (ap.blocked_until is null or ap.blocked_until < now()) join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled
        where l.next_check_at < now() - interval '10 minutes' and not exists (select 1 from public.monitoring_jobs j where j.listing_id = l.id and j.status in ('queued', 'running'))
          and exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' where ml.listing_id = l.id and private.is_entitled(m.user_id)))),
    'workers', (select coalesce(jsonb_agg(to_jsonb(x) order by x.last_seen_at desc), '[]') from (select *, last_seen_at > now() - interval '2 minutes' as online from public.worker_heartbeats) x),
    'notifications', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select channel, count(*) filter (where status in ('sent', 'delivered')) as sent, count(*) filter (where status = 'failed') as failed, count(*) filter (where status = 'pending' and next_attempt_at < now() - interval '5 minutes') as late from public.notification_deliveries where created_at > now() - interval '1 day' group by channel) x),
    'payments', jsonb_build_object('last_event_at', (select max(received_at) from public.payment_events), 'unprocessed', (select count(*) from public.payment_events where processed_at is null and received_at < now() - interval '10 minutes'), 'errors_7d', (select count(*) from public.payment_events where error is not null and received_at > now() - interval '7 days')),
    'backup', jsonb_build_object('last_archived_at', (select last_archived_time from pg_catalog.pg_stat_archiver), 'failed_at', (select last_failed_time from pg_catalog.pg_stat_archiver), 'last_check', private.setting('last_backup_check', 'null')),
    'errors', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select * from (
        (select 'Price check' as source, finished_at as at, last_error as message from public.monitoring_jobs where status = 'dead' and last_error is not null order by finished_at desc limit 20)
        union all (select initcap(channel) || ' message', created_at, last_error from public.notification_deliveries where status = 'failed' and last_error is not null order by created_at desc limit 20)
        union all (select 'Payment notice', received_at, error from public.payment_events where error is not null order by received_at desc limit 20)) e order by at desc limit 40) x));
end $$;

create function public.admin_set_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  if not (private.has_permission('system.write') or p_key in ('trials_enabled', 'trial_days', 'payment_grace_days', 'renewal_reminder_days') and private.has_permission('billing.write')
    or p_key in ('monitoring_enabled', 'max_concurrent_jobs', 'global_min_interval_minutes') and private.has_permission('operations.write')) then raise exception 'forbidden' using errcode = '42501'; end if;
  why := private.reason(p_reason);
  select value into o from public.system_settings where key = p_key for update;
  if p_key is null or p_key not in ('trials_enabled', 'trial_days', 'monitoring_enabled', 'maintenance_mode', 'max_concurrent_jobs', 'global_min_interval_minutes', 'payment_grace_days', 'renewal_reminder_days') or o is null then raise exception 'setting_locked'; end if;
  if p_key in ('trials_enabled', 'monitoring_enabled', 'maintenance_mode') then
    if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,6}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'trial_days' and n not between 1 and 90 or p_key in ('payment_grace_days', 'renewal_reminder_days') and n not between 1 and 30 or p_key = 'max_concurrent_jobs' and n not between 1 and 200 or p_key = 'global_min_interval_minutes' and n not between 15 and 10080 then raise exception 'bad_input'; end if;
  end if;
  if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;
create function public.admin_set_flag(p_key text, p_enabled boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('system.write'); why := private.reason(p_reason);
  update public.feature_flags set enabled = p_enabled, updated_by = auth.uid(), updated_at = now() where key = p_key and enabled <> p_enabled;
  if not found then raise exception 'no_change'; end if;
  perform private.audit('flag.update', 'flag', p_key, to_jsonb(not p_enabled), to_jsonb(p_enabled), why);
end $$;
create function public.admin_record_backup_check(p_note text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('system.write'); why := private.reason(p_note);
  insert into public.system_settings (key, value, description, updated_by) values ('last_backup_check', jsonb_build_object('at', now(), 'note', why), 'When a person last checked that backups exist and can be restored', auth.uid())
    on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();
  perform private.audit('backup.check', 'system', null, null, null, why);
end $$;

create function public.admin_team() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('security.read');
  return (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select ur.user_id, coalesce(p.display_name, u.email) as name, u.email, ur.role_code, r.name as role, ur.granted_at, exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified') as two_step
    from public.user_roles ur join public.profiles p on p.id = ur.user_id join auth.users u on u.id = ur.user_id join public.roles r on r.code = ur.role_code order by u.email, r.name) x);
end $$;
create function public.admin_grant_role(p_email text, p_role text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; uid uuid;
begin
  perform private.require('security.write'); why := private.reason(p_reason);
  select id into uid from auth.users where lower(email) = lower(trim(p_email)) and email_confirmed_at is not null;
  if uid is null then raise exception 'no_such_account'; end if;
  if uid = auth.uid() then raise exception 'own_account'; end if;
  insert into public.user_roles (user_id, role_code, granted_by) values (uid, p_role, auth.uid()) on conflict do nothing;
  if not found then raise exception 'no_change'; end if;
  insert into public.security_events (user_id, kind, severity, detail) values (uid, 'role_granted', 'warning', jsonb_build_object('role', p_role));
  perform private.audit('role.grant', 'user', uid::text, null, jsonb_build_object('role', p_role), why);
exception when foreign_key_violation then raise exception 'bad_input';
end $$;
-- Nobody can remove their own role, so at least one owner always remains.
create function public.admin_revoke_role(p_user uuid, p_role text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('security.write'); why := private.reason(p_reason);
  if p_user = auth.uid() then raise exception 'own_account'; end if;
  -- Two owners removing each other at the same moment must not leave none.
  perform pg_advisory_xact_lock(hashtext('owner_bootstrap')); perform private.require('security.write');
  delete from public.user_roles where user_id = p_user and role_code = p_role;
  if not found then raise exception 'no_change'; end if;
  insert into public.security_events (user_id, kind, severity, detail) values (p_user, 'role_removed', 'warning', jsonb_build_object('role', p_role));
  perform private.audit('role.revoke', 'user', p_user::text, jsonb_build_object('role', p_role), null, why);
end $$;
create function public.admin_export_audit(p_from date, p_to date) returns jsonb language plpgsql security definer set search_path = '' as $$
declare out jsonb;
begin
  perform private.require('security.read');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 100 then raise exception 'bad_date'; end if;
  select coalesce(jsonb_agg(to_jsonb(a) order by a.id), '[]') into out from public.administrator_audit_logs a where created_at >= p_from::timestamp at time zone 'Australia/Sydney' and created_at < (p_to + 1)::timestamp at time zone 'Australia/Sydney';
  perform private.audit('audit.export', 'audit', null, null, jsonb_build_object('from', p_from, 'to', p_to, 'rows', jsonb_array_length(out)), null);
  return out;
end $$;

alter table public.legal_documents add column reviewed_by_lawyer text, add column published_at timestamptz;
create function public.admin_publish_legal(p_kind text, p_version text, p_lawyer text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.legal_documents;
begin
  perform private.require('system.write'); why := private.reason(p_reason);
  if p_version is null or p_version !~ '^[0-9][0-9A-Za-z.]{0,19}$' then raise exception 'bad_version'; end if;
  if char_length(trim(coalesce(p_lawyer, ''))) < 3 then raise exception 'lawyer_required'; end if;
  select * into o from public.legal_documents where kind = p_kind and version = p_version;
  if o.status in ('published', 'retired') then raise exception 'version_used'; end if;
  -- Customers must accept again, because only the newest version counts.
  insert into public.legal_documents (kind, version, status, requires_reacceptance, effective_at, reviewed_by_lawyer, published_at) values (p_kind, p_version, 'published', true, now(), left(trim(p_lawyer), 200), now())
    on conflict (kind, version) do update set status = 'published', requires_reacceptance = true, effective_at = now(), reviewed_by_lawyer = excluded.reviewed_by_lawyer, published_at = now();
  update public.legal_documents set status = 'retired' where kind = p_kind and version <> p_version and status <> 'retired';
  perform private.audit('legal.publish', 'legal_document', p_kind || ' ' || p_version, null, jsonb_build_object('lawyer', left(trim(p_lawyer), 200)), why);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

create table public.privacy_incidents (
  id uuid primary key default gen_random_uuid(),
  found_at timestamptz not null,
  contained_at timestamptz,
  summary text not null check (char_length(summary) between 10 and 4000),
  information_kinds text not null check (char_length(information_kinds) between 2 and 1000),
  people_affected int check (people_affected >= 0),
  -- The Privacy Act allows 30 days to assess a suspected eligible data breach.
  assessment_due_at timestamptz generated always as (((found_at at time zone 'UTC') + interval '30 days') at time zone 'UTC') stored,
  outcome text not null default 'assessing' check (outcome in ('assessing', 'not_eligible', 'notified')),
  reasoning text check (char_length(reasoning) <= 4000),
  oaic_notified_at timestamptz, people_notified_at timestamptz, closed_at timestamptz,
  created_by uuid not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  check (outcome = 'assessing' or char_length(reasoning) >= 10),
  check (outcome <> 'notified' or oaic_notified_at is not null),
  check (closed_at is null or outcome <> 'assessing')
);
comment on table public.privacy_incidents is 'Suspected or actual data breaches. Must not name the people affected.';
create trigger touch before update on public.privacy_incidents for each row execute function private.touch();
alter table public.privacy_incidents enable row level security;
revoke all on public.privacy_incidents from anon, authenticated;
grant select on public.privacy_incidents to authenticated; grant all on public.privacy_incidents to service_role;
create policy admin_read on public.privacy_incidents for select to authenticated using ((select private.has_permission('security.read')));
create function public.admin_save_incident(p_id uuid, p jsonb, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; o public.privacy_incidents; n public.privacy_incidents;
begin
  if not (private.has_permission('security.write') or private.has_permission('system.write')) then raise exception 'forbidden' using errcode = '42501'; end if;
  why := private.reason(p_reason);
  if p_id is null then
    insert into public.privacy_incidents (found_at, contained_at, summary, information_kinds, people_affected, created_by)
    values ((p ->> 'found_at')::timestamptz, (p ->> 'contained_at')::timestamptz, trim(p ->> 'summary'), trim(p ->> 'information_kinds'), (p ->> 'people_affected')::int, auth.uid()) returning * into n;
  else
    select * into o from public.privacy_incidents where id = p_id for update; if o.id is null then raise exception 'not_found'; end if;
    if o.closed_at is not null then raise exception 'incident_closed'; end if;
    update public.privacy_incidents set contained_at = (p ->> 'contained_at')::timestamptz, summary = trim(p ->> 'summary'), information_kinds = trim(p ->> 'information_kinds'), people_affected = (p ->> 'people_affected')::int, outcome = p ->> 'outcome', reasoning = nullif(trim(p ->> 'reasoning'), ''),
      oaic_notified_at = (p ->> 'oaic_notified_at')::timestamptz, people_notified_at = (p ->> 'people_notified_at')::timestamptz, closed_at = case when (p ->> 'close')::boolean then now() end where id = p_id returning * into n;
  end if;
  if n.found_at > now() + interval '5 minutes' then raise exception 'bad_date'; end if;
  perform private.audit(case when p_id is null then 'incident.create' else 'incident.update' end, 'privacy_incident', n.id::text, case when p_id is not null then to_jsonb(o) end, to_jsonb(n), why);
  return n.id;
exception when check_violation or not_null_violation then raise exception 'incident_incomplete'; when invalid_text_representation or invalid_datetime_format then raise exception 'bad_input';
end $$;

create function public.admin_legal_summary() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('system.read');
  return jsonb_build_object('customers', (select count(*) from public.profiles),
    'documents', (select coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object('current', public.current_legal_versions() ->> d.kind = d.version, 'accepted', (select count(*) from public.terms_acceptances a where a.kind = d.kind and a.version = d.version)) order by d.kind, d.effective_at desc), '[]') from public.legal_documents d),
    'consents', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select purpose, count(*) filter (where granted) as granted, count(*) filter (where not granted) as withdrawn from (select distinct on (user_id, purpose) purpose, granted from public.privacy_consents order by user_id, purpose, created_at desc) c group by purpose) x),
    'privacy_requests', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select id, category, subject, status, created_at, created_at + interval '30 days' as due_at from public.support_requests where category in ('privacy', 'complaint') and status <> 'resolved' and private.has_permission('support.read') order by created_at limit 100) x));
end $$;
grant execute on function public.admin_system_health(), public.admin_set_setting(text, jsonb, text), public.admin_set_flag(text, boolean, text), public.admin_record_backup_check(text), public.admin_team(), public.admin_grant_role(text, text, text), public.admin_revoke_role(uuid, text, text),
  public.admin_export_audit(date, date), public.admin_publish_legal(text, text, text, text), public.admin_save_incident(uuid, jsonb, text), public.admin_legal_summary() to authenticated;
grant execute on all functions in schema private to service_role;
