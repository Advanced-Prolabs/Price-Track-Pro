-- Administration: plans, coupons, refunds and financial reports.
-- The payment provider is called by the website after these succeed. An invoice is marked refunded only by the provider's own notice.
create function public.admin_save_plan(p_id uuid, p jsonb, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; o public.subscription_plans; n public.subscription_plans; f text[];
begin
  perform private.require('billing.write'); why := private.reason(p_reason);
  select array_agg(x order by x) into f from jsonb_array_elements_text(coalesce(p -> 'features', '[]')) x;
  f := coalesce(f, '{}');
  if not f <@ '{comparison,advanced_rules,priority}'::text[] then raise exception 'bad_input'; end if;
  if p_id is null then
    insert into public.subscription_plans (code, name, description, price_cents, billing_interval, max_products, max_listings_per_product, min_interval_minutes, sms_per_month, history_days, features, is_public, sort_order)
    values (p ->> 'code', trim(p ->> 'name'), coalesce(p ->> 'description', ''), (p ->> 'price_cents')::int, coalesce(p ->> 'billing_interval', 'month'), (p ->> 'max_products')::int, (p ->> 'max_listings_per_product')::int,
      (p ->> 'min_interval_minutes')::int, (p ->> 'sms_per_month')::int, (p ->> 'history_days')::int, f, (p ->> 'is_public')::boolean, coalesce((p ->> 'sort_order')::int, 0)) returning * into n;
  else
    select * into o from public.subscription_plans where id = p_id for update;
    if o.id is null then raise exception 'not_found'; end if;
    if o.is_trial and ((p ->> 'price_cents')::int <> 0 or not (p ->> 'is_public')::boolean) then raise exception 'trial_plan_is_free'; end if;
    update public.subscription_plans set name = trim(p ->> 'name'), description = coalesce(p ->> 'description', ''), price_cents = (p ->> 'price_cents')::int, billing_interval = coalesce(p ->> 'billing_interval', billing_interval),
      max_products = (p ->> 'max_products')::int, max_listings_per_product = (p ->> 'max_listings_per_product')::int, min_interval_minutes = (p ->> 'min_interval_minutes')::int, sms_per_month = (p ->> 'sms_per_month')::int,
      history_days = (p ->> 'history_days')::int, features = f, is_public = (p ->> 'is_public')::boolean, sort_order = coalesce((p ->> 'sort_order')::int, sort_order) where id = p_id returning * into n;
  end if;
  if n.name = '' or not n.is_trial and n.price_cents < 100 then raise exception 'bad_input'; end if;
  perform private.audit(case when p_id is null then 'plan.create' else 'plan.update' end, 'plan', n.id::text, case when p_id is not null then to_jsonb(o) end, to_jsonb(n), why);
  return n.id;
exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range then raise exception 'bad_input';
  when unique_violation then raise exception 'code_taken';
end $$;

create function public.admin_create_coupon(p jsonb, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; c public.coupons;
begin
  perform private.require('billing.write'); why := private.reason(p_reason);
  if upper(p ->> 'code') !~ '^[A-Z0-9]{4,30}$' or (p ->> 'max_redemptions')::int < 1 or (p ->> 'expires_at')::timestamptz <= now() then raise exception 'bad_input'; end if;
  insert into public.coupons (code, percent_off, amount_off_cents, duration_months, max_redemptions, expires_at)
  values (upper(p ->> 'code'), (p ->> 'percent_off')::int, (p ->> 'amount_off_cents')::int, (p ->> 'duration_months')::int, (p ->> 'max_redemptions')::int, (p ->> 'expires_at')::timestamptz) returning * into c;
  perform private.audit('coupon.create', 'coupon', c.id::text, null, to_jsonb(c), why);
  return c.id;
exception when check_violation or not_null_violation or invalid_text_representation or numeric_value_out_of_range or invalid_datetime_format then raise exception 'bad_input';
  when unique_violation then raise exception 'code_taken';
end $$;
create function public.admin_set_coupon_active(p_id uuid, p_active boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('billing.write'); why := private.reason(p_reason);
  update public.coupons set active = p_active where id = p_id and active <> p_active;
  if not found then raise exception 'no_change'; end if;
  perform private.audit('coupon.' || case when p_active then 'enable' else 'disable' end, 'coupon', p_id::text, jsonb_build_object('active', not p_active), jsonb_build_object('active', p_active), why);
end $$;

-- Checks and records the decision to refund. Returns a key that stops the same refund being sent twice.
create function public.admin_request_refund(p_invoice uuid, p_cents int, p_reason text) returns text language plpgsql security definer set search_path = '' as $$
declare why text; i public.invoices;
begin
  perform private.require('billing.write'); why := private.reason(p_reason);
  select * into i from public.invoices where id = p_invoice for update;
  if i.id is null then raise exception 'not_found'; end if;
  if i.user_id = auth.uid() then raise exception 'own_account'; end if;
  if i.status not in ('paid', 'partially_refunded') then raise exception 'not_refundable'; end if;
  if p_cents is null or p_cents < 1 or p_cents > i.total_cents - i.refunded_cents then raise exception 'refund_too_large'; end if;
  perform private.audit('refund.request', 'invoice', p_invoice::text, jsonb_build_object('refunded_cents', i.refunded_cents), jsonb_build_object('refund_cents', p_cents, 'user_id', i.user_id), why);
  return 'refund-' || p_invoice || '-' || i.refunded_cents || '-' || p_cents;
end $$;
create function public.admin_request_cancel(p_subscription uuid, p_at_period_end boolean, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; s public.subscriptions;
begin
  perform private.require('billing.write'); why := private.reason(p_reason);
  select * into s from public.subscriptions where id = p_subscription and source = 'provider' and status in ('active', 'past_due');
  if s.id is null then raise exception 'not_found'; end if;
  perform private.audit('subscription.cancel_request', 'subscription', s.id::text, jsonb_build_object('status', s.status), jsonb_build_object('at_period_end', p_at_period_end, 'user_id', s.user_id), why);
end $$;

create function public.admin_commercial_summary() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('billing.read');
  return (with paid as (
      -- What each subscriber agreed to pay. Older rows have no recorded price, so the plan's price is used.
      select s.*, p.name as plan, coalesce((to_jsonb(s) ->> 'price_cents')::int, p.price_cents) as cents, coalesce(to_jsonb(s) ->> 'billing_interval', p.billing_interval) as every
      from public.subscriptions s join public.subscription_plans p on p.id = s.plan_id where s.source = 'provider'),
    live as (select * from paid where status in ('active', 'past_due')),
    cohort as (select t.user_id, exists (select 1 from paid s where s.user_id = t.user_id and s.status <> 'incomplete' and s.created_at >= t.started_at) as converted from public.trial_records t
      where t.started_at >= now() - interval '120 days' and t.started_at < now() - interval '30 days')
    select jsonb_build_object(
      'mrr_cents', (select coalesce(round(sum(case when every = 'year' then cents / 12.0 else cents end)), 0) from live where status = 'active'),
      'subscribers', (select count(*) from live), 'past_due', (select count(*) from live where status = 'past_due'), 'ending', (select count(*) from live where cancel_at_period_end),
      'granted', (select count(*) from public.subscriptions where source = 'admin_grant' and status = 'active' and current_period_end > now()),
      'trials_active', (select count(*) from public.trial_records where status = 'active' and ends_at > now()),
      'cancelled_30d', (select count(*) from paid where cancelled_at >= now() - interval '30 days'),
      'cohort', (select count(*) from cohort), 'cohort_converted', (select count(*) from cohort where converted),
      'by_plan', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select plan, count(*) as subscribers from live group by plan order by 2 desc) x),
      'failed_payments', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (select i.id, i.number, i.user_id, i.total_cents, i.status, i.issued_at from public.invoices i where i.status in ('open', 'uncollectible') order by i.issued_at desc limit 50) x),
      'months', (select jsonb_agg(jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'total_cents', coalesce(x.total, 0), 'gst_cents', coalesce(x.gst, 0), 'refunded_cents', coalesce(x.refunded, 0), 'invoices', coalesce(x.n, 0)) order by m)
        from generate_series(date_trunc('month', now() at time zone 'Australia/Sydney') - interval '11 months', date_trunc('month', now() at time zone 'Australia/Sydney'), interval '1 month') m
        left join (select date_trunc('month', paid_at at time zone 'Australia/Sydney') as mm, sum(total_cents) as total, sum(gst_cents) as gst, sum(refunded_cents) as refunded, count(*) as n from public.invoices where paid_at is not null group by 1) x on x.mm = m)));
end $$;

create function public.admin_export_invoices(p_from date, p_to date) returns jsonb language plpgsql security definer set search_path = '' as $$
declare out jsonb;
begin
  perform private.require('billing.read');
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then raise exception 'bad_date'; end if;
  select coalesce(jsonb_agg(to_jsonb(x)), '[]') into out from (select i.number, i.provider_invoice_id, i.user_id as customer_id, i.status, i.currency, i.total_cents, i.gst_cents, i.refunded_cents, i.issued_at, i.paid_at from public.invoices i
    where i.issued_at >= p_from::timestamp at time zone 'Australia/Sydney' and i.issued_at < (p_to + 1)::timestamp at time zone 'Australia/Sydney' order by i.issued_at) x;
  perform private.audit('invoices.export', 'invoice', null, null, jsonb_build_object('from', p_from, 'to', p_to, 'rows', jsonb_array_length(out)), null);
  return out;
end $$;
grant execute on function public.admin_save_plan(uuid, jsonb, text), public.admin_create_coupon(jsonb, text), public.admin_set_coupon_active(uuid, boolean, text), public.admin_request_refund(uuid, int, text),
  public.admin_request_cancel(uuid, boolean, text), public.admin_commercial_summary(), public.admin_export_invoices(date, date) to authenticated;
-- Administrators see every plan with its provider link; customers still see only the public columns.
create function public.admin_plans() returns setof public.subscription_plans language plpgsql stable security definer set search_path = '' as $$
begin if not (private.has_permission('billing.read') or private.has_permission('customers.read')) then raise exception 'forbidden' using errcode = '42501'; end if;
  return query select * from public.subscription_plans order by sort_order, price_cents; end $$;
grant execute on function public.admin_plans() to authenticated;
create function public.admin_billing_settings() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('billing.read');
  return (select jsonb_agg(jsonb_build_object('key', key, 'value', value, 'description', description, 'updated_at', updated_at) order by key desc) from public.system_settings where key in ('trials_enabled', 'trial_days', 'payment_grace_days', 'renewal_reminder_days'));
end $$;
grant execute on function public.admin_billing_settings() to authenticated;
