-- Browser diagnoses: one visit to a product page, looked at closely, and a person's own visit beside it.
-- Requests are kept as method, host, path and parameter names. Cookies, headers, parameter values, answers and page
-- text are never stored. Everything here is deleted after 30 days.
create table public.browser_diagnoses (
  id uuid primary key default gen_random_uuid(),
  retailer_id uuid not null references public.retailers on delete cascade,
  listing_id uuid references public.product_listings on delete set null,
  url text not null, variant_key text not null default '', visible boolean,
  status text not null default 'queued' check (status in ('queued', 'done', 'failed')), error text,
  report jsonb check (pg_column_size(report) < 400000), result jsonb,
  -- Reading rules that the page's own data suggests. They do nothing until they are a tested and approved version.
  rules jsonb, basis text[] not null default '{}', version_id uuid references public.retailer_adapter_versions on delete set null,
  own_visit jsonb check (pg_column_size(own_visit) < 200000),
  shot bytea check (octet_length(shot) <= 1500000),
  requested_by uuid not null, created_at timestamptz not null default now(), finished_at timestamptz
);
comment on table public.browser_diagnoses is 'What happened inside our browser on one page. Holds no cookies, headers, parameter values or answers. Kept for 30 days.';
create index on public.browser_diagnoses (created_at desc);
create index on public.browser_diagnoses (retailer_id, created_at desc);
create index on public.browser_diagnoses (listing_id);
create index on public.browser_diagnoses (version_id);
create unique index one_waiting_diagnosis on public.browser_diagnoses (retailer_id) where status = 'queued';
alter table public.browser_diagnoses enable row level security;
revoke all on public.browser_diagnoses from anon, authenticated;
grant all on public.browser_diagnoses to service_role;

alter table public.monitoring_jobs drop constraint monitoring_jobs_kind_check;
alter table public.monitoring_jobs add constraint monitoring_jobs_kind_check check (kind in ('preview', 'monitor', 'recheck', 'discover', 'adapter_test', 'human', 'feed', 'diagnose'));
alter table public.retailer_adapters add column rules_checked_at timestamptz, add column rules_checked_with text;

/* ready: a diagnosis can run now. old: the price checker is running, but its version can't do this yet. off: none is running. */
create function private.diagnosis_state() returns text language sql stable security definer set search_path = '' as $$
  select case when not exists (select 1 from public.browser_workers where last_seen_at > now() - interval '90 seconds') or not exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes') then 'off'
    when exists (select 1 from public.browser_workers where last_seen_at > now() - interval '90 seconds' and stats -> 'features' ? 'diagnose') and exists (select 1 from public.worker_heartbeats where kind = 'tracker' and last_seen_at > now() - interval '2 minutes' and stats -> 'features' ? 'diagnose') then 'ready' else 'old' end $$;

/* Called by the tracker. Ends what can't finish, deletes what is old, and replays saved pages against the rules in use
   after each change of the reader, and at least every week. Replaying a saved page visits no store. */
create function private.diagnosis_upkeep(p_version text) returns int language plpgsql security definer set search_path = '' as $$
declare r record; g record; t uuid; n int := 0;
begin
  update public.browser_diagnoses d set status = 'failed', error = 'reader_unavailable', finished_at = now() where d.status = 'queued' and d.created_at < now() - interval '1 minute'
    and not exists (select 1 from public.monitoring_jobs j where j.subject_id = d.id and j.status in ('queued', 'running'));
  delete from public.browser_diagnoses where created_at < now() - interval '30 days';
  for r in select ra.retailer_id, ra.active_version_id as version from public.retailer_adapters ra join public.retailer_adapter_versions v on v.id = ra.active_version_id and v.status = 'active'
      where (ra.rules_checked_with is distinct from p_version or ra.rules_checked_at < now() - interval '7 days') and exists (select 1 from public.adapter_test_pages p where p.retailer_id = ra.retailer_id) limit 20 for update of ra skip locked loop
    for g in select id, url, variant_key from public.adapter_test_pages where retailer_id = r.retailer_id order by created_at desc limit 10 loop
      insert into public.adapter_tests (version_id, page_id, url, variant_key) values (r.version, g.id, g.url, g.variant_key) returning id into t;
      insert into public.monitoring_jobs (kind, subject_id, priority, max_attempts) values ('adapter_test', t, 60, 2); n := n + 1;
    end loop;
    update public.retailer_adapters set rules_checked_at = now(), rules_checked_with = p_version where retailer_id = r.retailer_id;
  end loop;
  return n;
end $$;

create function public.admin_start_diagnosis(p_url text, p_listing uuid, p_visible boolean, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; rid uuid; vk text := ''; id_ uuid; h text; s text;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  if p_listing is not null then select retailer_id, url, variant_key into rid, p_url, vk from public.product_listings where id = p_listing;
  else h := lower(substring(p_url from '^https://([^/?#:@]+)')); select d.retailer_id into rid from public.retailer_domains d where h = d.domain or right(h, char_length(d.domain) + 1) = '.' || d.domain order by char_length(d.domain) desc limit 1; end if;
  if rid is null then raise exception 'unknown_store'; end if;
  if not private.on_store(rid, p_url) then raise exception 'wrong_store'; end if;
  -- A store that has said no is not opened for a diagnosis either.
  if not private.may_visit(rid) then raise exception 'store_closed'; end if;
  if not (select ap.allow_browser from public.retailer_access_policies ap where ap.retailer_id = rid) then raise exception 'store_closed'; end if;
  s := private.diagnosis_state(); if s = 'off' then raise exception 'reader_offline'; elsif s = 'old' then raise exception 'checker_old'; end if;
  if (select count(*) from public.browser_diagnoses where retailer_id = rid and created_at > now() - interval '1 day') >= 12 then raise exception 'diagnosis_limit'; end if;
  insert into public.browser_diagnoses (retailer_id, listing_id, url, variant_key, visible, requested_by) values (rid, p_listing, p_url, vk, p_visible, auth.uid()) returning id into id_;
  -- With the store named on it, the job keeps the store's own wait between visits.
  insert into public.monitoring_jobs (kind, subject_id, retailer_id, priority, max_attempts) values ('diagnose', id_, rid, 15, 1);
  perform private.audit('browser.diagnose', 'browser_diagnosis', id_::text, null, jsonb_build_object('url', p_url, 'visible', p_visible), why);
  return id_;
exception when unique_violation then raise exception 'check_running';
end $$;

create function public.admin_diagnoses(p_id uuid default null, p_retailer uuid default null, p_page int default 1) returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.require('operations.read');
  return (with hit as (select d.* from public.browser_diagnoses d where (p_id is null or d.id = p_id) and (p_retailer is null or d.retailer_id = p_retailer))
    select jsonb_build_object('state', private.diagnosis_state(), 'total', (select count(*) from hit), 'rows', (select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]') from (
      select h.id, h.retailer_id, h.listing_id, h.url, h.visible, h.status, h.error, h.result, h.basis, h.version_id, h.created_at, h.finished_at, h.own_visit is not null as compared, h.rules is not null as has_rules, h.shot is not null as has_shot,
        h.report ->> 'outcome' as outcome, h.report ->> 'reason' as reason, r.name as retailer, l.title, (select p.product_id from public.product_listings p where p.id = h.listing_id) as product_id, v.status as version_status, v.revision,
        case when p_id is not null then h.report end as report, case when p_id is not null then h.own_visit end as own_visit, case when p_id is not null then h.rules end as rules, private.may_visit(h.retailer_id) as may_visit
      from hit h join public.retailers r on r.id = h.retailer_id left join public.product_listings l on l.id = h.listing_id left join public.retailer_adapter_versions v on v.id = h.version_id
      order by h.created_at desc limit 25 offset 25 * (greatest(coalesce(p_page, 1), 1) - 1)) x)));
end $$;

/* Adds or removes a person's own visit. It is used for the comparison and for nothing else. */
create function public.admin_attach_visit(p_id uuid, p_visit jsonb) returns void language plpgsql security definer set search_path = '' as $$
declare d public.browser_diagnoses;
begin
  perform private.require('operations.write'); select * into d from public.browser_diagnoses where id = p_id for update; if d.id is null then raise exception 'not_found'; end if;
  if p_visit is not null then
    if jsonb_typeof(p_visit) <> 'object' or pg_column_size(p_visit) > 190000 or exists (select 1 from jsonb_object_keys(p_visit) k where k not in ('host', 'app', 'traits', 'requests', 'timing')) then raise exception 'bad_input'; end if;
    if p_visit ->> 'host' is not null and not private.on_store(d.retailer_id, 'https://' || (p_visit ->> 'host') || '/') then raise exception 'other_store_file'; end if;
  end if;
  update public.browser_diagnoses set own_visit = p_visit where id = p_id;
  perform private.audit(case when p_visit is null then 'browser.visit_remove' else 'browser.visit_add' end, 'browser_diagnosis', p_id::text, null, jsonb_build_object('requests', jsonb_array_length(coalesce(p_visit -> 'requests', '[]'))), null);
end $$;

/* Turns a finding into a proposed version. It is tested on other products and approved by a person like any other. */
create function public.admin_diagnosis_rules(p_id uuid, p_reason text) returns uuid language plpgsql security definer set search_path = '' as $$
declare why text; d public.browser_diagnoses; v uuid;
begin
  perform private.require('operations.write'); why := private.reason(p_reason);
  select * into d from public.browser_diagnoses where id = p_id for update; if d.id is null then raise exception 'not_found'; end if;
  if d.rules is null then raise exception 'no_change'; end if;
  v := private.add_version(d.retailer_id, 'operator', d.rules, d.basis, d.url, auth.uid());
  update public.browser_diagnoses set version_id = v where id = d.id;
  perform private.audit('adapter.propose', 'adapter_version', v::text, null, jsonb_build_object('retailer_id', d.retailer_id, 'diagnosis', d.id), why);
  return v;
end $$;

create or replace function public.admin_shot(p_kind text, p_id uuid) returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if p_kind = 'session' then perform private.require('operations.write'); return (select encode(shot, 'base64') from public.browser_sessions where id = p_id); end if;
  perform private.require('operations.read');
  if p_kind = 'diagnosis' then return (select encode(shot, 'base64') from public.browser_diagnoses where id = p_id); end if;
  return (select encode(image, 'base64') from public.diagnostic_shots where id = p_id);
end $$;

revoke execute on function private.diagnosis_state(), private.diagnosis_upkeep(text) from public, anon, authenticated;
grant execute on function private.diagnosis_state(), private.diagnosis_upkeep(text) to service_role;
do $$ declare f text; begin
  foreach f in array array['admin_start_diagnosis(text, uuid, boolean, text)', 'admin_diagnoses(uuid, uuid, int)', 'admin_attach_visit(uuid, jsonb)', 'admin_diagnosis_rules(uuid, text)'] loop
    execute format('revoke execute on function public.%s from public, anon', f); execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
notify pgrst, 'reload schema';
