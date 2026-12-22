-- A customer who turned on two-step sign-in must finish it before the API answers, whichever
-- client is used. The website checks too, but anybody can call the API without the website.
create function private.check_request() returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is not null and coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2'
     and exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified') then
    raise exception 'second_step_required' using errcode = '42501';
  end if;
end $$;
revoke all on function private.check_request() from public;
grant usage on schema private to anon, authenticated, service_role;
grant execute on function private.check_request() to anon, authenticated, service_role;
alter role authenticator set pgrst.db_pre_request = 'private.check_request';
notify pgrst, 'reload config';
