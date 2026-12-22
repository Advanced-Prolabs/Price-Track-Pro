-- An account made for someone carries a password that another person has seen. The site asks for a new one at the
-- first sign-in, and choosing one clears the mark. People cannot edit app metadata themselves.
create function private.clear_temporary_password() returns trigger language plpgsql set search_path = '' as $$
begin
  new.raw_app_meta_data := new.raw_app_meta_data - 'temporary_password';
  return new;
end $$;
revoke execute on function private.clear_temporary_password() from public, anon, authenticated;
create trigger clear_temporary_password before update of encrypted_password on auth.users for each row
  when (old.encrypted_password is distinct from new.encrypted_password and old.raw_app_meta_data ? 'temporary_password')
  execute function private.clear_temporary_password();
