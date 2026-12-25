-- Automatic price research (the analyst): a durable queue of price requests that the tracker claims, sends to the
-- isolated browser reader and records. The queue is the record of what still has to be looked at: a worker that stops
-- mid-way loses nothing, and no person has to open a shop page or type a price.
-- Nothing in this file opens a shop or holds a price. An accepted result goes back through the same supplier path as
-- every other price, so it passes the same checks.

-- Safe to run again: an earlier attempt that stopped half way may have left the type, the table or some functions behind.
do $$ begin
  -- A type left by a run that stopped before the table existed has nothing using it, and may have the wrong values.
  if to_regclass('public.price_requests') is null then drop type if exists public.price_request_status; end if;
  create type public.price_request_status as enum
    ('pending', 'processing', 'retry_scheduled', 'completed', 'failed', 'unsupported', 'expired');
exception when duplicate_object then null; end $$;

create table if not exists public.price_requests (
  id uuid primary key default gen_random_uuid(),
  -- What to look at. One of the pages a customer follows.
  listing_id uuid not null references public.product_listings on delete cascade,
  retailer_id uuid not null references public.retailers on delete cascade,
  product_id uuid references public.products on delete set null,
  -- The connection the answer is sent back through. The worker never chooses it: it comes from the store's connection.
  supplier_id uuid references public.price_suppliers on delete set null,
  -- Who the page belongs to. A page somebody added themselves is only ever looked at for that person.
  owner_id uuid references public.profiles on delete set null,
  reason text not null default 'scheduled' check (char_length(reason) between 1 and 60),
  currency text,
  status public.price_request_status not null default 'pending',
  scheduled_at timestamptz not null default now(),
  next_attempt_at timestamptz,
  expires_at timestamptz,
  attempts int not null default 0 check (attempts >= 0),
  max_attempts int not null default 4 check (max_attempts between 1 and 20),
  -- The worker that holds it, and until when. A lease that runs out is taken back by another worker.
  lease_owner text,
  lease_expires_at timestamptz,
  -- The id of this look, sent to the reader. A repeated send of it is answered from the reader's memory, not by a
  -- second visit to the store.
  execution_id uuid,
  -- What the look came to: a price, a definite failure, or a store that may not be visited.
  outcome text check (outcome in ('confirmed', 'failed', 'unsupported')),
  -- The id of the message sent to Price Track. It is the same on every retry, so a repeat is counted once.
  event_id text,
  -- The exact message to deliver, kept until Price Track answers. A delivery that fails is sent again as it is,
  -- without looking at the page a second time.
  delivery jsonb check (delivery is null or jsonb_typeof(delivery) = 'object'),
  delivery_attempts int not null default 0 check (delivery_attempts >= 0),
  -- Price Track's answer: accepted, accepted:duplicate, noted:<why>, checked, refused:<why>, unanswered.
  delivery_ack text,
  acked_at timestamptz,
  result_status public.observation_status,
  error_code text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
-- One live request per page and reason: a second request for the same thing is answered with the one already there.
create unique index if not exists one_live_price_request on public.price_requests (listing_id, reason)
  where status in ('pending', 'processing', 'retry_scheduled');
create index if not exists price_requests_due on public.price_requests (coalesce(next_attempt_at, scheduled_at))
  where status in ('pending', 'retry_scheduled');
create index if not exists price_requests_leased on public.price_requests (lease_expires_at) where status = 'processing';
create index if not exists price_requests_retailer on public.price_requests (retailer_id, status);
create index if not exists price_requests_listing on public.price_requests (listing_id, created_at desc);
create index if not exists price_requests_events on public.price_requests (event_id) where event_id is not null;
drop trigger if exists touch on public.price_requests;
create trigger touch before update on public.price_requests for each row execute function private.touch();

alter table public.price_requests enable row level security;
revoke all on public.price_requests from anon, authenticated;
grant all on public.price_requests to service_role;

/* The switch that turns automatic price research on. Off until an administrator turns it on. */
insert into public.system_settings (key, value, description)
  values ('analyst_enabled', 'false', 'Automatic price research looks at pages and sends what it reads through a supplier connection')
  on conflict (key) do nothing;

/* The supplier connection that covers a store, if there is one. The worker sends the answer through this connection. */
create or replace function private.supplier_for(p_retailer uuid) returns uuid language sql stable security definer set search_path = '' as $$
  select d.supplier_id from public.data_sources d join public.price_suppliers s on s.id = d.supplier_id and s.closed_at is null
  where d.retailer_id = p_retailer and d.supplier_id is not null limit 1 $$;

/* The key that signs a message from this connection. Never sent to a browser: only the tracker asks for it. */
create or replace function private.supplier_key(p_supplier uuid) returns text language sql stable security definer set search_path = '' as $$
  select secret from private.price_supplier_keys where supplier_id = p_supplier $$;

/* Asks for one look at a page. A request that is already waiting is handed back instead of a second one. */
create or replace function public.request_price(p_listing uuid, p_reason text default 'scheduled', p_expires interval default interval '6 hours') returns public.price_requests
language plpgsql security definer set search_path = '' as $$
declare l public.product_listings; r public.price_requests; who uuid := auth.uid();
begin
  if p_reason is null or char_length(trim(p_reason)) not between 1 and 60 then raise exception 'bad_input'; end if;
  if p_expires is null or p_expires < interval '5 minutes' or p_expires > interval '7 days' then raise exception 'bad_input'; end if;
  select * into l from public.product_listings where id = p_listing;
  if l.id is null then raise exception 'not_found'; end if;
  -- A page added by a customer is only ever looked at for that customer.
  if l.owner_id is not null and l.owner_id is distinct from who then raise exception 'not_found'; end if;
  -- A person may ask about a page they follow; the tracker may ask about any page.
  if who is not null and not private.has_permission('operations.write')
     and not exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active' where ml.listing_id = l.id and m.user_id = who) then
    raise exception 'not_found';
  end if;
  insert into public.price_requests (listing_id, retailer_id, product_id, supplier_id, owner_id, reason, currency, expires_at)
    values (l.id, l.retailer_id, l.product_id, private.supplier_for(l.retailer_id), l.owner_id, trim(p_reason), l.currency, now() + p_expires)
  on conflict (listing_id, reason) where status in ('pending', 'processing', 'retry_scheduled') do nothing;
  select * into r from public.price_requests where listing_id = l.id and reason = trim(p_reason)
    order by (status in ('pending', 'processing', 'retry_scheduled')) desc, created_at desc limit 1;
  return r;
end $$;
revoke execute on function public.request_price(uuid, text, interval) from public, anon;
grant execute on function public.request_price(uuid, text, interval) to authenticated, service_role;

/* Takes waiting requests, one worker at a time. A request another worker holds is skipped, not waited for.
   A request whose message is already written is taken for delivery only: the page is not looked at again. */
create or replace function private.claim_price_requests(p_worker text, p_lease_seconds int, p_limit int) returns setof public.price_requests
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(p_worker, '') = '' then raise exception 'bad_input'; end if;
  return query
  with due as (
    select r.id from public.price_requests r
      join public.product_listings l on l.id = r.listing_id
      join public.retailer_access_policies ap on ap.retailer_id = r.retailer_id
    where r.status in ('pending', 'retry_scheduled')
      and coalesce(r.next_attempt_at, r.scheduled_at) <= now()
      and (r.lease_expires_at is null or r.lease_expires_at <= now())
      -- A message already read is still delivered after the request has run out of time, and whatever the store's
      -- rules say about visiting: the page is not opened again for it.
      and (r.delivery is not null
        or (r.expires_at is null or r.expires_at > now()) and ap.access in ('allowed', 'unreviewed') and (ap.blocked_until is null or ap.blocked_until < now()))
    order by coalesce(r.next_attempt_at, r.scheduled_at), r.created_at
    limit greatest(coalesce(p_limit, 1), 1)
    for update of r skip locked)
  update public.price_requests r set
      status = 'processing',
      attempts = r.attempts + case when r.delivery is null then 1 else 0 end,
      lease_owner = p_worker,
      lease_expires_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 120), 1)),
      execution_id = case when r.delivery is null then gen_random_uuid() else r.execution_id end,
      event_id = coalesce(r.event_id, 'analyst_' || r.id::text)
    from due where r.id = due.id
    returning r.*;
end $$;

/* Gives back requests whose worker stopped answering, closes the ones nobody may look at any more, and ends the ones
   that have been tried often enough. */
create or replace function private.recover_price_requests() returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.price_requests
    set status = case
        when delivery is not null and delivery_attempts >= max_attempts then 'failed'
        when delivery is null and attempts >= max_attempts then 'failed'
        else 'retry_scheduled' end::public.price_request_status,
      lease_owner = null, lease_expires_at = null, last_error = 'the worker stopped answering',
      error_code = 'lease_expired', next_attempt_at = now(),
      completed_at = case
        when delivery is not null and delivery_attempts >= max_attempts then now()
        when delivery is null and attempts >= max_attempts then now() end
    where status = 'processing' and lease_expires_at < now();
  get diagnostics n = row_count;
  update public.price_requests set status = 'expired', completed_at = now(), lease_owner = null, lease_expires_at = null, error_code = 'expired'
    where status in ('pending', 'retry_scheduled') and delivery is null and expires_at < now();
  -- A store that may not be visited is left alone until a person says otherwise.
  update public.price_requests r set status = 'unsupported', completed_at = now(), error_code = 'store_not_available',
      last_error = 'this store may not be visited'
    from public.retailer_access_policies ap where ap.retailer_id = r.retailer_id and r.status in ('pending', 'retry_scheduled')
      and r.delivery is null and ap.access not in ('allowed', 'unreviewed');
  return n;
end $$;

/* Queues pages that are due and are covered by a supplier connection. Off unless an administrator turns it on. */
create or replace function private.queue_price_requests(p_max int default 200) returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  if private.setting('analyst_enabled', 'false') <> 'true' or private.setting('monitoring_enabled', 'true') <> 'true' then return 0; end if;
  with due as (
    select l.id, l.retailer_id, private.supplier_for(l.retailer_id) as supplier_id, l.currency
    from public.product_listings l
      join public.retailer_access_policies ap on ap.retailer_id = l.retailer_id and ap.access in ('allowed', 'unreviewed')
      join public.retailer_adapters ra on ra.retailer_id = l.retailer_id and ra.enabled
      cross join lateral (select count(*) as watchers from public.monitored_listings ml
        join public.monitored_products m on m.id = ml.monitored_product_id and m.status = 'active'
        cross join lateral private.entitlement(m.user_id) e where ml.listing_id = l.id and e.plan_id is not null) w
    where l.next_check_at <= now() and w.watchers > 0 and l.owner_id is null
      and private.supplier_for(l.retailer_id) is not null
      and not exists (select 1 from public.price_requests r where r.listing_id = l.id and r.status in ('pending', 'processing', 'retry_scheduled'))
    order by l.next_check_at limit greatest(coalesce(p_max, 1), 1))
  insert into public.price_requests (listing_id, retailer_id, supplier_id, reason, currency, expires_at)
    select d.id, d.retailer_id, d.supplier_id, 'scheduled', d.currency, now() + interval '6 hours' from due d
    on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

/* Only the tracker may call these. No customer, no anonymous caller, and never a browser. */
revoke execute on function private.claim_price_requests(text, integer, integer) from public, anon, authenticated;
revoke execute on function private.recover_price_requests() from public, anon, authenticated;
revoke execute on function private.queue_price_requests(integer) from public, anon, authenticated;
revoke execute on function private.supplier_for(uuid) from public, anon, authenticated;
revoke execute on function private.supplier_key(uuid) from public, anon, authenticated;
grant execute on function private.claim_price_requests(text, integer, integer) to service_role;
grant execute on function private.recover_price_requests() to service_role;
grant execute on function private.queue_price_requests(integer) to service_role;
grant execute on function private.supplier_for(uuid) to service_role;
grant execute on function private.supplier_key(uuid) to service_role;
notify pgrst, 'reload schema';
