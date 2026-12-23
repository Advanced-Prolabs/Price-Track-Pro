-- How often a page is checked depends on its store, the customer's plan and our capacity, not on one fixed time.

-- Plans. Only a plan still on the shared five minutes changes; a time that an administrator chose stays.
alter table public.subscription_plans disable trigger guard_owner_plan;
update public.subscription_plans set min_interval_minutes = case code when 'pro' then 60 when 'premium' then 15 else 360 end where min_interval_minutes = 5 and code in ('trial', 'basic', 'pro', 'premium');
alter table public.subscription_plans enable trigger guard_owner_plan;

-- Stores. Until a person has read a store's rules, a page there is opened once an hour at most. An administrator can
-- change it for each store, with a reason that is kept in the audit log.
alter table public.retailer_access_policies alter column min_interval_minutes set default 60,
  add column cooldown_hours int not null default 24 check (cooldown_hours between 1 and 720);
update public.retailer_access_policies set min_interval_minutes = 60 where min_interval_minutes = 5 and access <> 'allowed';

-- Products already tracked follow the plan of their customer.
update public.monitored_products m set interval_minutes = p.min_interval_minutes
  from (select distinct user_id from public.monitored_products) u cross join lateral private.entitlement(u.user_id) e join public.subscription_plans p on p.id = e.plan_id
  where m.user_id = u.user_id and m.interval_minutes < p.min_interval_minutes;
alter table public.monitored_products alter column interval_minutes set default 360;

-- A newly tracked page is looked at again when its store allows it, instead of always after five minutes.
do $$ declare f record; src text; begin
  for f in select * from (values
    ('private.follow_link(uuid,uuid,text)', 'now() + interval ''5 minutes'')', 'now() + make_interval(mins => (select ap.min_interval_minutes from public.retailer_access_policies ap where ap.retailer_id = l.retailer_id)))'),
    ('public.admin_update_retailer(uuid,jsonb,text)', 'max_concurrency = (p ->> ''max_concurrency'')::int,', 'max_concurrency = (p ->> ''max_concurrency'')::int, cooldown_hours = coalesce((p ->> ''cooldown_hours'')::int, cooldown_hours),')) x(fn, old, new) loop
    src := replace(pg_get_functiondef(f.fn::regprocedure), chr(13), '');
    if strpos(src, f.old) = 0 then raise exception 'Unexpected version of %', f.fn; end if;
    execute replace(src, f.old, f.new);
  end loop;
end $$;

-- Every reading says what kind of price it is. A member price is kept apart, in member_cents, and is never the price.
alter table public.price_observations add column price_type text check (price_type in ('regular', 'promotional'));
update public.price_observations set price_type = case when original_cents > amount_cents then 'promotional' else 'regular' end where amount_cents is not null;
grant select (price_type) on public.price_observations to authenticated;
notify pgrst, 'reload schema';
