-- The owner can see the app as a chosen customer sees it. The database swaps who is asking for that one request and makes
-- the request read only, so the customer's own access rules decide what is shown and nothing can be changed.
create table private.view_sessions (
  admin_id uuid primary key references auth.users (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '1 hour'
);
create index on private.view_sessions (user_id);
revoke all on private.view_sessions from public, anon, authenticated;

create function public.admin_view_as(p_user uuid, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text;
begin
  perform private.require('security.write'); why := private.reason(p_reason); perform private.guard_target(p_user);
  -- Seeing the app as an administrator would lend their permissions too.
  if exists (select 1 from public.user_roles where user_id = p_user) then raise exception 'administrator_account'; end if;
  insert into private.view_sessions (admin_id, user_id) values (auth.uid(), p_user)
    on conflict (admin_id) do update set user_id = excluded.user_id, started_at = now(), expires_at = excluded.expires_at;
  perform private.audit('customer.view_as', 'user', p_user::text, null, null, why);
end $$;
create function public.admin_stop_viewing() returns void language plpgsql security definer set search_path = '' as $$
declare who uuid;
begin
  perform private.require('security.write');
  delete from private.view_sessions where admin_id = auth.uid() returning user_id into who;
  if who is not null then perform private.audit('customer.view_ended', 'user', who::text, null, null, null); end if;
end $$;

-- As before, and then swaps the identity when an administrator asks to view as somebody. It is no longer marked stable, because it sets values for the request.
create or replace function private.check_request() returns void language plpgsql volatile security definer set search_path = '' as $$
declare me uuid := auth.uid(); asked text; target uuid;
begin
  if me is null then return; end if;
  if coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' and exists (select 1 from auth.mfa_factors f where f.user_id = me and f.status = 'verified') then
    raise exception 'second_step_required' using errcode = '42501';
  end if;
  asked := coalesce(nullif(current_setting('request.headers', true), ''), '{}')::json ->> 'x-view-as';
  if coalesce(asked, '') = '' then return; end if;
  select s.user_id into target from private.view_sessions s where s.admin_id = me and s.user_id::text = asked and s.expires_at > now()
    and private.has_permission('security.write') and not exists (select 1 from public.user_roles r where r.user_id = s.user_id);
  if target is null then raise exception 'view_ended' using errcode = '42501'; end if;
  -- Read only first. Postgres refuses to turn it off again once the request has read anything.
  perform set_config('transaction_read_only', 'on', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', target, 'role', 'authenticated', 'aal', 'aal2', 'viewed_by', me)::text, true);
  perform set_config('request.jwt.claim.sub', target::text, true);
end $$;

-- Tells the website whose account it is showing. Empty unless this request is a viewing.
create function public.viewing() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', u.id, 'email', u.email, 'until', s.expires_at) from private.view_sessions s join auth.users u on u.id = s.user_id
  where s.user_id = auth.uid() and s.admin_id::text = auth.jwt() ->> 'viewed_by' and s.expires_at > now() $$;

revoke execute on function public.admin_view_as(uuid, text), public.admin_stop_viewing(), public.viewing() from public, anon;
grant execute on function public.admin_view_as(uuid, text), public.admin_stop_viewing(), public.viewing() to authenticated;
notify pgrst, 'reload schema';
