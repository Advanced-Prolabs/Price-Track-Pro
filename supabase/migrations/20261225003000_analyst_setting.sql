-- Automatic price research (the analyst) is switched on and off from the admin area like the other settings.
-- It was left out of the list of settings an administrator may change, so turning it on needed a hand-written update.
-- This puts it beside the scheduled checks it belongs with: operations.write may change it, and it takes true or false.

-- The setting itself is created by 20261225002000_price_requests.sql. Without it there is no switch to throw, so stop.
do $$ begin
  if not exists (select 1 from public.system_settings where key = 'analyst_enabled') then raise exception 'analyst_enabled is missing'; end if;
end $$;

create or replace function public.admin_set_setting(p_key text, p_value jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o jsonb; n int;
begin
  if not (private.has_permission('system.write') or p_key in ('trials_enabled', 'trial_days', 'payment_grace_days', 'renewal_reminder_days') and private.has_permission('billing.write')
    or p_key in ('monitoring_enabled', 'max_concurrent_jobs', 'global_min_interval_minutes', 'analyst_enabled') and private.has_permission('operations.write')) then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_key = 'admin_requires_mfa' then perform private.require('security.write'); end if;
  why := private.reason(p_reason);
  select value into o from public.system_settings where key = p_key for update;
  if p_key is null or p_key not in ('trials_enabled', 'trial_days', 'monitoring_enabled', 'maintenance_mode', 'max_concurrent_jobs', 'global_min_interval_minutes', 'analyst_enabled', 'payment_grace_days', 'renewal_reminder_days', 'admin_requires_mfa') or o is null then raise exception 'setting_locked'; end if;
  if p_key in ('trials_enabled', 'monitoring_enabled', 'maintenance_mode', 'admin_requires_mfa', 'analyst_enabled') then
    if jsonb_typeof(p_value) is distinct from 'boolean' then raise exception 'bad_input'; end if;
  else
    if jsonb_typeof(p_value) is distinct from 'number' or p_value::text !~ '^\d{1,6}$' then raise exception 'bad_input'; end if; n := p_value::text::int;
    if p_key = 'trial_days' and n not between 1 and 90 or p_key in ('payment_grace_days', 'renewal_reminder_days') and n not between 1 and 30 or p_key = 'max_concurrent_jobs' and n not between 1 and 200 or p_key = 'global_min_interval_minutes' and n not between 5 and 10080 then raise exception 'bad_input'; end if;
  end if;
  if o = p_value then raise exception 'no_change'; end if;
  update public.system_settings set value = p_value, updated_by = auth.uid(), updated_at = now() where key = p_key;
  perform private.audit('setting.update', 'setting', p_key, o, p_value, why);
end $$;
revoke all on function public.admin_set_setting(text, jsonb, text) from public, anon;
grant execute on function public.admin_set_setting(text, jsonb, text) to authenticated;

notify pgrst, 'reload schema';
