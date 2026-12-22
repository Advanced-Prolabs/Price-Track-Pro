-- Paid subscriptions. The payment provider is the source of truth: these functions copy its current
-- state here. Each copy carries the time it was started, so an older copy can never replace a newer one.
alter table public.subscriptions
  add column price_cents int check (price_cents >= 0),
  add column billing_interval text check (billing_interval in ('month', 'year')),
  add column scheduled_plan_id uuid references public.subscription_plans,
  add column scheduled_at timestamptz,
  add column synced_at timestamptz;
create index on public.subscriptions (scheduled_plan_id) where scheduled_plan_id is not null;
create index on public.subscriptions (user_id, created_at desc);
alter table public.invoices add column synced_at timestamptz;

insert into public.system_settings (key, value, description) values
  ('payment_grace_days', '7', 'Days a paid plan keeps working after a renewal payment fails'),
  ('renewal_reminder_days', '7', 'Days before a paid plan renews that the customer is reminded by email');

-- Evidence of what a customer agreed to before they were charged. Kept without a name after an account is deleted.
create table public.billing_agreements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles on delete set null,
  plan_id uuid not null references public.subscription_plans,
  action text not null check (action in ('subscribe', 'change_plan')),
  price_cents int not null,
  currency text not null,
  billing_interval text not null,
  coupon_id uuid references public.coupons on delete set null,
  wording text not null,
  agreed_at timestamptz not null default now()
);
create index on public.billing_agreements (user_id, agreed_at desc);
create index on public.billing_agreements (plan_id);
create index on public.billing_agreements (coupon_id);
alter table public.billing_agreements enable row level security;
revoke all on public.billing_agreements from anon, authenticated;
grant select on public.billing_agreements to authenticated;
grant all on public.billing_agreements to service_role;
create policy own_read on public.billing_agreements for select to authenticated
  using (user_id = (select auth.uid()) or (select private.has_permission('billing.read')));

-- What a coupon is worth, or null. Wrong codes are counted, so codes cannot be guessed in bulk.
create function private.usable_coupon(p_code text) returns public.coupons language sql stable security definer set search_path = '' as $$
  select c from public.coupons c where upper(c.code) = upper(trim(p_code)) and c.active and (c.expires_at is null or c.expires_at > now())
    and (c.max_redemptions is null or c.redemptions < c.max_redemptions) limit 1 $$;
create function public.check_coupon(p_code text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare c public.coupons;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  perform private.hit_rate_limit('coupon:' || auth.uid(), 20, interval '1 hour');
  c := private.usable_coupon(p_code);
  if c.id is null then return null; end if;
  return jsonb_build_object('code', c.code, 'percent_off', c.percent_off, 'amount_off_cents', c.amount_off_cents, 'duration_months', c.duration_months);
end $$;

-- Records agreement and checks everything that must hold before a customer is sent to pay.
create function public.agree_to_billing(p_plan text, p_action text, p_price_cents int, p_wording text, p_coupon text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); p public.subscription_plans; c public.coupons; a uuid;
begin
  if uid is null then raise exception 'not_signed_in'; end if;
  perform private.hit_rate_limit('billing:' || uid, 20, interval '1 hour');
  if not exists (select 1 from public.profiles where id = uid and status = 'active') then raise exception 'account_not_active'; end if;
  if not exists (select 1 from auth.users where id = uid and email_confirmed_at is not null) then raise exception 'email_not_verified'; end if;
  if not private.has_accepted(uid) then raise exception 'terms_not_accepted'; end if;
  select * into p from public.subscription_plans where code = p_plan and is_public and not is_trial;
  if p.id is null then raise exception 'plan_not_available'; end if;
  if p.price_cents <> p_price_cents then raise exception 'price_changed'; end if;
  if nullif(trim(p_coupon), '') is not null then
    c := private.usable_coupon(p_coupon);
    if c.id is null then raise exception 'coupon_not_valid'; end if;
  end if;
  insert into public.billing_agreements (user_id, plan_id, action, price_cents, currency, billing_interval, coupon_id, wording)
  values (uid, p.id, p_action, p.price_cents, p.currency, p.billing_interval, c.id, left(p_wording, 1000)) returning id into a;
  return jsonb_build_object('agreement_id', a, 'plan_id', p.id, 'coupon_id', c.id);
end $$;

-- Moving to a smaller plan must not leave more running than that plan allows. Nothing is deleted.
create function private.fit_to_plan(uid uuid) returns void language plpgsql security definer set search_path = '' as $$
declare p public.subscription_plans; products int; rules int;
begin
  select sp.* into p from private.entitlement(uid) e join public.subscription_plans sp on sp.id = e.plan_id;
  if p.id is null then return; end if;
  with too_many_stores as (
    select m.id from public.monitored_products m where m.user_id = uid and m.status = 'active'
      and (select count(*) from public.monitored_listings ml where ml.monitored_product_id = m.id) > p.max_listings_per_product),
  beyond as (
    select m.id from public.monitored_products m where m.user_id = uid and m.status = 'active' and m.id not in (select id from too_many_stores)
    order by m.created_at, m.id offset p.max_products)
  update public.monitored_products set status = 'paused' where id in (select id from too_many_stores union all select id from beyond);
  get diagnostics products = row_count;
  -- The existing guard raises each interval to the plan's minimum.
  update public.monitored_products set interval_minutes = p.min_interval_minutes where user_id = uid and status = 'active' and interval_minutes < p.min_interval_minutes;
  update public.monitoring_rules r set status = 'paused' from public.monitored_products m
    where m.id = r.monitored_product_id and m.user_id = uid and r.status <> 'paused' and r.type in ('new_low', 'cheapest_retailer', 'discount_pct') and not 'advanced_rules' = any (p.features);
  get diagnostics rules = row_count;
  if p.sms_per_month = 0 then
    update public.monitoring_rules r set channels = case when r.channels = '{sms}' then '{in_app,email}' else array_remove(r.channels, 'sms') end
      from public.monitored_products m where m.id = r.monitored_product_id and m.user_id = uid and 'sms' = any (r.channels);
  end if;
  if products + rules > 0 then
    perform private.notify(uid, 'billing', 'Some tracking was paused to fit your plan',
      format('Your %s plan covers %s products with up to %s stores each. We paused %s products and %s alerts. Nothing was deleted, and you can choose which ones run.', p.name, p.max_products, p.max_listings_per_product, products, rules),
      '/products', 'fit_plan:' || uid || ':' || gen_random_uuid(), 'billing', '{}', '{email}');
  end if;
end $$;
create function private.on_subscription_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin perform private.fit_to_plan(new.user_id); return null; end $$;
create trigger fit_to_plan after insert or update of plan_id, status on public.subscriptions for each row execute function private.on_subscription_change();

-- A paused product with too many stores stays paused until stores are removed.
create function private.guard_resume() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if (select count(*) from public.monitored_listings where monitored_product_id = new.id) >
     (select sp.max_listings_per_product from private.entitlement(new.user_id) e join public.subscription_plans sp on sp.id = e.plan_id)
    then raise exception 'limit_listings'; end if;
  return new;
end $$;
create trigger guard_resume before update of status on public.monitored_products for each row
  when (new.status = 'active' and old.status <> 'active') execute function private.guard_resume();

-- Provider side. Only the website's server can call these, after it has checked with the provider.
create function public.billing_clock() returns timestamptz language sql volatile set search_path = '' as $$ select clock_timestamp() $$;

-- False when this event was already handled in full. An event that failed earlier is handled again.
create function public.billing_event_begin(p_provider text, p_event text, p_type text, p_payload jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare done timestamptz;
begin
  insert into public.payment_events (provider, provider_event_id, event_type, payload) values (p_provider, p_event, p_type, p_payload)
  on conflict (provider, provider_event_id) do nothing;
  select processed_at into done from public.payment_events where provider = p_provider and provider_event_id = p_event;
  return done is null;
end $$;
create function public.billing_event_finish(p_provider text, p_event text, p_user uuid, p_error text) returns void
language sql security definer set search_path = '' as $$
  update public.payment_events set processed_at = case when p_error is null then now() end, error = left(p_error, 500),
    user_id = coalesce((select id from public.profiles where id = p_user), user_id)
  where provider = p_provider and provider_event_id = p_event $$;

-- Puts something a person must settle, such as a refund, in the support queue once.
create function public.billing_raise_issue(p_key text, p_user uuid, p_subject text, p_message text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.payment_events (provider, provider_event_id, event_type, user_id, processed_at)
    values ('internal', p_key, 'issue_raised', (select id from public.profiles where id = p_user), now()) on conflict do nothing;
  if not found then return; end if;
  insert into public.support_requests (user_id, category, subject, message) values ((select id from public.profiles where id = p_user), 'billing', left(p_subject, 150), left(p_message, 5000));
end $$;

-- Returns ok, stale, no_account, or duplicate:<provider id> when the customer already has another paid plan.
create function public.billing_sync_subscription(s jsonb, p_at timestamptz) returns text
language plpgsql security definer set search_path = '' as $$
declare
  ref text := s ->> 'id'; st public.subscription_status := (s ->> 'status')::public.subscription_status; cur public.subscriptions; r public.subscriptions;
  uid uuid; p public.subscription_plans; sched uuid; other text; live boolean := st in ('active', 'past_due'); was_live boolean; first_live boolean; was_cancelling boolean; until text;
begin
  uid := coalesce((select user_id from public.subscriptions where provider_subscription_id = ref), (s ->> 'user_id')::uuid);
  if uid is null or not exists (select 1 from public.profiles where id = uid) then return 'no_account'; end if;
  perform pg_advisory_xact_lock(hashtext('billing:' || uid));
  select * into cur from public.subscriptions where provider_subscription_id = ref for update;
  if cur.synced_at > p_at then return 'stale'; end if;
  select * into p from public.subscription_plans where id = (s ->> 'plan_id')::uuid;
  if p.id is null then select * into p from public.subscription_plans where provider_price_id = s ->> 'price_id'; end if;
  if p.id is null then raise exception 'no plan matches provider price %', s ->> 'price_id'; end if;
  select id into sched from public.subscription_plans where id = (s ->> 'scheduled_plan_id')::uuid;
  was_live := coalesce(cur.status in ('active', 'past_due'), false); was_cancelling := coalesce(cur.cancel_at_period_end, false);
  first_live := live and (cur.id is null or cur.status = 'incomplete');
  if live then
    select provider_subscription_id into other from public.subscriptions where user_id = uid and source = 'provider' and status in ('active', 'past_due') and provider_subscription_id <> ref;
    if other is not null then return 'duplicate:' || other; end if;
    update public.subscriptions set status = 'expired' where user_id = uid and source = 'admin_grant' and status in ('active', 'past_due');
  end if;
  insert into public.subscriptions as t (user_id, plan_id, status, source, provider, provider_customer_id, provider_subscription_id, current_period_start, current_period_end, grace_until,
      cancel_at_period_end, cancelled_at, price_cents, billing_interval, scheduled_plan_id, scheduled_at, synced_at)
    values (uid, p.id, st, 'provider', s ->> 'provider', s ->> 'customer_id', ref, (s ->> 'period_start')::timestamptz, (s ->> 'period_end')::timestamptz,
      case when st = 'past_due' then now() + make_interval(days => (private.setting('payment_grace_days', '7'))::text::int) end,
      (s ->> 'cancelling')::boolean, (s ->> 'cancelled_at')::timestamptz, (s ->> 'price_cents')::int, s ->> 'interval', sched, case when sched is not null then (s ->> 'scheduled_at')::timestamptz end, p_at)
  on conflict (provider_subscription_id) do update set plan_id = excluded.plan_id, status = excluded.status, provider_customer_id = excluded.provider_customer_id,
      current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
      -- The grace period runs from the first failed payment and is not restarted by later attempts.
      grace_until = case when excluded.status = 'past_due' then coalesce(t.grace_until, excluded.grace_until) end,
      cancel_at_period_end = excluded.cancel_at_period_end, cancelled_at = excluded.cancelled_at, price_cents = excluded.price_cents, billing_interval = excluded.billing_interval,
      scheduled_plan_id = excluded.scheduled_plan_id, scheduled_at = excluded.scheduled_at, synced_at = excluded.synced_at
  returning * into r;
  if first_live then
    update public.trial_records set status = 'converted' where user_id = uid and status in ('active', 'expired');
    update public.coupons set redemptions = redemptions + 1 where id = (s ->> 'coupon_id')::uuid;
  end if;
  until := to_char(r.current_period_end at time zone 'Australia/Sydney', 'FMDD Mon YYYY');
  if first_live then
    perform private.notify(uid, 'billing', format('Your %s plan has started', p.name), format('Your plan renews automatically every %s. The next renewal is on %s. You can cancel at any time on your subscription page, and your invoices are there too.', r.billing_interval, until), '/subscription', 'sub_start:' || ref, 'billing', '{}', '{email}');
  end if;
  if live and r.cancel_at_period_end and not was_cancelling then
    perform private.notify(uid, 'billing', 'Your plan is cancelled', format('You will not be charged again. Your %s plan keeps working until %s.', p.name, until), '/subscription', 'sub_cancel:' || ref || ':' || extract(epoch from p_at), 'billing', '{}', '{email}');
  elsif was_live and not live then
    perform private.notify(uid, 'billing', format('Your %s plan has ended', p.name), 'Monitoring is paused. Your products and alerts are saved if you choose a plan again.', '/subscription', 'sub_end:' || ref, 'billing', '{}', '{email}');
  end if;
  if live and was_live and cur.plan_id <> r.plan_id then
    perform private.notify(uid, 'billing', format('You are now on the %s plan', p.name), format('It costs $%s a %s and renews automatically. The next renewal is on %s.', to_char(r.price_cents / 100.0, 'FM999990.00'), r.billing_interval, until), '/subscription', 'sub_plan:' || ref || ':' || extract(epoch from p_at), 'billing', '{}', '{email}');
  elsif live and r.scheduled_plan_id is not null and r.scheduled_plan_id is distinct from cur.scheduled_plan_id then
    perform private.notify(uid, 'billing', 'Your plan will change at renewal', format('You keep the %s plan until %s. After that you move to the %s plan.', p.name, until, (select name from public.subscription_plans where id = r.scheduled_plan_id)), '/subscription', 'sub_sched:' || ref || ':' || extract(epoch from p_at), 'billing', '{}', '{email}');
  end if;
  if st = 'past_due' and cur.status is distinct from 'past_due' then
    perform private.notify(uid, 'billing', 'Your payment did not go through', format('Update your card by %s to keep your %s plan running. We will try the payment again.', to_char(r.grace_until at time zone 'Australia/Sydney', 'FMDD Mon YYYY'), p.name), '/subscription', 'sub_due:' || ref || ':' || extract(epoch from p_at), 'billing', '{}', '{email}');
  end if;
  return 'ok';
end $$;

create function public.billing_sync_invoice(i jsonb, p_at timestamptz) returns text
language plpgsql security definer set search_path = '' as $$
declare sub public.subscriptions; total int := (i ->> 'total_cents')::int; back int := (i ->> 'refunded_cents')::int; n int;
begin
  select * into sub from public.subscriptions where provider_subscription_id = i ->> 'subscription_ref';
  insert into public.invoices as t (user_id, subscription_id, provider, provider_invoice_id, number, status, total_cents, gst_cents, refunded_cents, currency, hosted_url, issued_at, paid_at, synced_at)
    values ((select id from public.profiles where id = coalesce(sub.user_id, (i ->> 'user_id')::uuid)), sub.id, i ->> 'provider', i ->> 'id', i ->> 'number',
      case when back > 0 and back >= total then 'refunded' when back > 0 then 'partially_refunded' else i ->> 'status' end,
      total, (i ->> 'gst_cents')::int, back, i ->> 'currency', i ->> 'hosted_url', (i ->> 'issued_at')::timestamptz, (i ->> 'paid_at')::timestamptz, p_at)
  on conflict (provider, provider_invoice_id) do update set user_id = coalesce(t.user_id, excluded.user_id), subscription_id = coalesce(excluded.subscription_id, t.subscription_id), number = excluded.number, status = excluded.status,
      total_cents = excluded.total_cents, gst_cents = excluded.gst_cents, refunded_cents = excluded.refunded_cents, hosted_url = excluded.hosted_url, issued_at = excluded.issued_at, paid_at = excluded.paid_at, synced_at = excluded.synced_at
    where t.synced_at is null or t.synced_at <= excluded.synced_at;
  get diagnostics n = row_count;
  return case when n = 0 then 'stale' else 'ok' end;
end $$;

-- Run by the tracker with its hourly maintenance.
create function private.billing_maintenance() returns int language plpgsql security definer set search_path = '' as $$
declare r record; n int := 0;
begin
  for r in select s.*, coalesce(np.name, p.name) as plan_name, coalesce(np.price_cents, s.price_cents) as next_cents, coalesce(np.billing_interval, s.billing_interval) as next_interval
    from public.subscriptions s join public.subscription_plans p on p.id = s.plan_id left join public.subscription_plans np on np.id = s.scheduled_plan_id
    where s.source = 'provider' and s.status = 'active' and not s.cancel_at_period_end and s.current_period_end > now()
      and s.current_period_end <= now() + make_interval(days => (private.setting('renewal_reminder_days', '7'))::text::int) loop
    if private.notify(r.user_id, 'billing', format('Your %s plan renews soon', r.plan_name), format('It renews on %s for $%s a %s, less any discount you have. To stop it, cancel on your subscription page before then.', to_char(r.current_period_end at time zone 'Australia/Sydney', 'FMDD Mon YYYY'), to_char(r.next_cents / 100.0, 'FM999990.00'), r.next_interval),
      '/subscription', 'sub_renew:' || r.id || ':' || extract(epoch from r.current_period_end), 'billing', '{}', '{email}') is not null then n := n + 1; end if;
  end loop;
  return n;
end $$;

revoke execute on function public.check_coupon(text), public.agree_to_billing(text, text, int, text, text), public.billing_clock(), public.billing_event_begin(text, text, text, jsonb),
  public.billing_event_finish(text, text, uuid, text), public.billing_raise_issue(text, uuid, text, text), public.billing_sync_subscription(jsonb, timestamptz), public.billing_sync_invoice(jsonb, timestamptz) from public, anon, authenticated;
revoke execute on function private.usable_coupon(text), private.fit_to_plan(uuid), private.on_subscription_change(), private.guard_resume(), private.billing_maintenance() from public, anon, authenticated;
grant execute on function public.check_coupon(text), public.agree_to_billing(text, text, int, text, text) to authenticated;
grant execute on function public.billing_clock(), public.billing_event_begin(text, text, text, jsonb), public.billing_event_finish(text, text, uuid, text), public.billing_raise_issue(text, uuid, text, text),
  public.billing_sync_subscription(jsonb, timestamptz), public.billing_sync_invoice(jsonb, timestamptz) to service_role;
