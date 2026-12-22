-- One record of who runs the site. The legal pages, messages and invoices read it, and staff edit it in Configuration.
create function private.valid_abn(p text) returns boolean language sql immutable set search_path = '' as $$
  -- The Australian Business Register's check: take 1 from the first digit, weight each digit, and the total divides by 89.
  select coalesce(p ~ '^[1-9]\d{10}$', false) and (select sum((substr(p, i, 1)::int - case i when 1 then 1 else 0 end) * (array[10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19])[i]) % 89 = 0 from generate_series(1, 11) i) $$;

create table public.business_profile (
  id boolean primary key default true check (id),
  legal_name text not null check (char_length(legal_name) between 2 and 200),
  abn text not null check (abn ~ '^\d{11}$'),
  address text not null check (char_length(address) between 5 and 300),
  state text not null check (state in ('Australian Capital Territory', 'New South Wales', 'Northern Territory', 'Queensland', 'South Australia', 'Tasmania', 'Victoria', 'Western Australia')),
  contact_email text not null check (contact_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and char_length(contact_email) <= 254),
  gst_registered boolean not null default false,
  updated_by uuid, updated_at timestamptz not null default now()
);
alter table public.business_profile enable row level security;
revoke all on public.business_profile from anon, authenticated;

-- Made up, and plainly so. The ABN fails the check above and example.com is reserved, so neither can belong to anyone.
insert into public.business_profile (legal_name, abn, address, state, contact_email)
values ('Placeholder Business Name', '00000000000', '1 Placeholder Street, Sampletown NSW 0000', 'New South Wales', 'contact@example.com');

-- Worked out from the values, so nobody can tick a made-up detail as real. The state counts with the address, because a real one can match.
create function private.business_placeholders(b public.business_profile) returns text[] language sql immutable set search_path = '' as $$
  select array_remove(array[
    case when b.legal_name ~* 'placeholder' then 'legal_name' end, case when not private.valid_abn(b.abn) then 'abn' end,
    case when b.address ~* 'placeholder' then 'address' end, case when b.address ~* 'placeholder' then 'state' end,
    case when b.contact_email ~* '(@|\.)example\.(com|net|org)(\.au)?$|\.(example|test|invalid|localhost)$' then 'contact_email' end], null) $$;

-- Public on purpose: a business has to show these on its website.
create function public.business_details() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('legal_name', b.legal_name, 'abn', b.abn, 'address', b.address, 'state', b.state, 'contact_email', b.contact_email, 'gst_registered', b.gst_registered, 'placeholders', to_jsonb(private.business_placeholders(b)), 'is_placeholder', cardinality(private.business_placeholders(b)) > 0, 'updated_at', b.updated_at) from public.business_profile b $$;

create function public.admin_save_business(p jsonb, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.business_profile; n public.business_profile; fake text[];
begin
  perform private.require('system.write'); why := private.reason(p_reason);
  select * into o from public.business_profile for update;
  n := o; n.legal_name := trim(p ->> 'legal_name'); n.abn := regexp_replace(coalesce(p ->> 'abn', ''), '\s', '', 'g'); n.address := trim(p ->> 'address'); n.state := p ->> 'state'; n.contact_email := lower(trim(p ->> 'contact_email')); n.gst_registered := coalesce((p ->> 'gst_registered')::boolean, false);
  if n = o then raise exception 'no_change'; end if;
  -- The made-up number may stay while other details are filled in, but a new one has to be right.
  if n.abn <> o.abn and not private.valid_abn(n.abn) then raise exception 'bad_abn'; end if;
  fake := private.business_placeholders(n);
  if n.gst_registered and cardinality(fake) > 0 then raise exception 'gst_needs_details'; end if;
  update public.business_profile set legal_name = n.legal_name, abn = n.abn, address = n.address, state = n.state, contact_email = n.contact_email, gst_registered = n.gst_registered, updated_by = auth.uid(), updated_at = now() where id; -- The API refuses an update without a condition.
  -- Messages to customers read these. Made-up details never go into a message.
  update public.system_settings set value = to_jsonb(case when 'legal_name' = any (fake) then '' else n.legal_name end), updated_by = auth.uid(), updated_at = now() where key = 'business_name';
  update public.system_settings set value = to_jsonb(case when 'contact_email' = any (fake) then '' else n.contact_email end), updated_by = auth.uid(), updated_at = now() where key = 'business_contact';
  perform private.audit('business.update', 'business', 'details', to_jsonb(o) - array['id', 'updated_by', 'updated_at'], to_jsonb(n) - array['id', 'updated_by', 'updated_at'], why);
exception when check_violation or not_null_violation or invalid_text_representation then raise exception 'bad_input';
end $$;

-- As before, and now refused while any business detail is made up.
create or replace function public.admin_publish_legal(p_kind text, p_version text, p_lawyer text, p_reason text) returns void language plpgsql security definer set search_path = '' as $$
declare why text; o public.legal_documents;
begin
  perform private.require('system.write'); why := private.reason(p_reason);
  if p_version is null or p_version !~ '^[0-9][0-9A-Za-z.]{0,19}$' then raise exception 'bad_version'; end if;
  if char_length(trim(coalesce(p_lawyer, ''))) < 3 then raise exception 'lawyer_required'; end if;
  if exists (select 1 from public.business_profile b where cardinality(private.business_placeholders(b)) > 0) then raise exception 'business_placeholder'; end if;
  select * into o from public.legal_documents where kind = p_kind and version = p_version;
  if o.status in ('published', 'retired') then raise exception 'version_used'; end if;
  -- Customers must accept again, because only the newest version counts.
  insert into public.legal_documents (kind, version, status, requires_reacceptance, effective_at, reviewed_by_lawyer, published_at) values (p_kind, p_version, 'published', true, now(), left(trim(p_lawyer), 200), now())
    on conflict (kind, version) do update set status = 'published', requires_reacceptance = true, effective_at = now(), reviewed_by_lawyer = excluded.reviewed_by_lawyer, published_at = now();
  update public.legal_documents set status = 'retired' where kind = p_kind and version <> p_version and status <> 'retired';
  perform private.audit('legal.publish', 'legal_document', p_kind || ' ' || p_version, null, jsonb_build_object('lawyer', left(trim(p_lawyer), 200)), why);
exception when check_violation or not_null_violation then raise exception 'bad_input';
end $$;

revoke all on function public.business_details(), public.admin_save_business(jsonb, text) from public, anon, authenticated;
grant execute on function public.business_details() to anon, authenticated, service_role;
grant execute on function public.admin_save_business(jsonb, text) to authenticated;
revoke all on function private.valid_abn(text), private.business_placeholders(public.business_profile) from public;
grant execute on all functions in schema private to service_role;
