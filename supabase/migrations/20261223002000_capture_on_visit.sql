-- Capture without a click, on a page that the customer opens themselves. It is off until they agree to it, on its own.
-- Nothing here opens a page: the extension reads one that is already in front of the customer, at a store they chose.
alter table public.privacy_consents drop constraint privacy_consents_purpose_check, add constraint privacy_consents_purpose_check check (purpose in ('marketing_email', 'marketing_sms', 'sms_alerts', 'email_alerts', 'email_reminders', 'assisted_capture', 'capture_on_visit'));
alter table public.captures add column on_visit boolean not null default false;
grant select (on_visit) on public.captures to authenticated;
comment on column public.captures.on_visit is 'Recorded when the customer opened the page, without pressing Capture Product.';

/* Both agreements have to stand: the one to capture at all, and this one. */
create function private.may_capture_on_visit(uid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select private.may_capture(uid) and coalesce((select granted from public.privacy_consents where user_id = uid and purpose = 'capture_on_visit' order by created_at desc limit 1), false) $$;

/* For the extension: the customer's own captured pages, so that it can compare addresses by itself and never has to ask
   us about a page they open. And how many prices wait for a capture, as the Refresh prices page counts them. */
create function public.capture_products() returns jsonb language sql stable security definer set search_path = '' as $$
  with mine as (select l.id, l.url, private.plain_variant(l.variant_key) as variant, l.last_confirmed_at, l.owner_id is not null as own, l.retailer_id, public.monitoring_state(l) as state
      from public.monitored_products m join public.monitored_listings ml on ml.monitored_product_id = m.id join public.product_listings l on l.id = ml.listing_id where m.user_id = auth.uid() and m.status = 'active' and private.may_capture(auth.uid()))
  select jsonb_build_object('on_visit', private.may_capture_on_visit(auth.uid()),
    'due', (select count(distinct id) from mine where own and state in ('capture', 'refresh', 'recapture') or not own and state = 'unavailable' and private.assisted_on(retailer_id)),
    'products', (select coalesce(jsonb_agg(distinct jsonb_build_object('url', url, 'variant', variant, 'last', last_confirmed_at)), '[]') from mine where own and last_confirmed_at is not null and private.may_capture_on_visit(auth.uid()))) $$;

/* Takes a page that the customer opened. Only one of their own products that they captured by hand before, and at most
   once in six hours. Everything else is checked as for any capture. */
create function public.capture_visited(p_url text, p_variant text, p_page jsonb, p_extension text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); l record; r jsonb;
begin
  if not private.may_capture_on_visit(uid) then raise exception 'capture_consent'; end if;
  select x.id, x.last_confirmed_at into l from public.product_listings x join public.monitored_listings ml on ml.listing_id = x.id join public.monitored_products m on m.id = ml.monitored_product_id
    where x.owner_id = uid and x.url = p_url and x.variant_key = private.owned_key(uid, left(p_variant, 150)) and x.last_confirmed_at is not null and m.user_id = uid and m.status = 'active' limit 1;
  if l.id is null then raise exception 'not_found'; end if;
  if l.last_confirmed_at > now() - interval '6 hours' or exists (select 1 from public.captures where listing_id = l.id and created_at > now() - interval '6 hours') then raise exception 'too_soon'; end if;
  r := public.capture_submit(p_url, p_variant, p_page, p_extension);
  update public.captures set on_visit = true where id = (r ->> 'capture')::uuid;
  return r;
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig, n.nspname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where (n.nspname, p.proname) in (('private', 'may_capture_on_visit'), ('public', 'capture_products'), ('public', 'capture_visited')) loop
    execute format('revoke execute on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to %s', f.sig, case when f.nspname = 'public' then 'authenticated, service_role' else 'service_role' end);
  end loop;
end $$;
notify pgrst, 'reload schema';
