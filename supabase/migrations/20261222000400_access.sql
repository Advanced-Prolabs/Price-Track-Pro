-- Row-level security and grants. Every public table has RLS on; anything without a policy is closed.
do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t.tablename);
    execute format('revoke all on public.%I from anon, authenticated', t.tablename);
    execute format('grant all on public.%I to service_role', t.tablename);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;
revoke execute on all functions in schema public from public, anon, authenticated;
revoke execute on all functions in schema private from public, anon, authenticated;
grant execute on function private.has_permission(text), private.is_entitled(uuid) to authenticated;
grant execute on all functions in schema private to service_role;

-- Anyone may read the public plan list.
grant select (id, code, name, description, price_cents, currency, gst_inclusive, billing_interval, max_products, max_listings_per_product, min_interval_minutes, sms_per_month, history_days, features, is_trial, is_public, sort_order) on public.subscription_plans to anon, authenticated;
create policy plans_read on public.subscription_plans for select to anon, authenticated using (is_public);
grant execute on function public.current_legal_versions() to anon, authenticated;
grant execute on function public.my_entitlement(), public.accept_legal(), public.activate_trial(), public.request_preview(text, text), public.confirm_preview(uuid, text, int, uuid),
  public.reject_preview(uuid, text), public.report_wrong_match(uuid, text), public.product_history(uuid, int), public.product_stats(uuid), public.search_products(text),
  public.request_phone_code(text), public.confirm_phone_code(text), public.set_consent(text, boolean, text), public.export_my_data(), public.delete_my_account() to authenticated;

-- Own rows only.
grant select, update (display_name, timezone) on public.profiles to authenticated;
create policy own_read on public.profiles for select to authenticated using (id = (select auth.uid()) or (select private.has_permission('customers.read')));
create policy own_update on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));
do $$ declare x text; begin
  foreach x in array array['subscriptions:billing.read', 'trial_records:customers.read', 'invoices:billing.read', 'terms_acceptances:customers.read', 'privacy_consents:customers.read',
    'support_requests:support.read', 'monitored_products:customers.read', 'url_previews:operations.read', 'notification_preferences:customers.read', 'alerts:customers.read',
    'notification_events:customers.read', 'notification_deliveries:customers.read', 'user_roles:security.read'] loop
    execute format('create policy own_read on public.%I for select to authenticated using (user_id = (select auth.uid()) or (select private.has_permission(%L)))', split_part(x, ':', 1), split_part(x, ':', 2));
    execute format('grant select on public.%I to authenticated', split_part(x, ':', 1));
  end loop;
end $$;
-- Message data can hold phone numbers, so it is not readable through the API.
revoke select on public.notification_deliveries from authenticated;
grant select (id, event_id, user_id, channel, template, status, attempts, created_at, sent_at, delivered_at, last_error, provider) on public.notification_deliveries to authenticated;
revoke select on public.trial_records from authenticated;
grant select (id, user_id, status, started_at, ends_at, risk_flags, created_at) on public.trial_records to authenticated;

grant insert (user_id, category, subject, message) on public.support_requests to authenticated;
create policy own_insert on public.support_requests for insert to authenticated with check (user_id = (select auth.uid()));
grant update (email_alerts, quiet_start, quiet_end) on public.notification_preferences to authenticated;
create policy own_update on public.notification_preferences for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant update (read_at) on public.notification_events to authenticated;
create policy own_update on public.notification_events for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
grant update (name, status, interval_minutes), delete on public.monitored_products to authenticated;
create policy own_update on public.monitored_products for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own_delete on public.monitored_products for delete to authenticated using (user_id = (select auth.uid()));

create function private.owns_monitor(m uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.monitored_products where id = m and user_id = auth.uid()) $$;
create function private.watches_listing(l uuid) returns boolean language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.monitored_listings ml join public.monitored_products m on m.id = ml.monitored_product_id where ml.listing_id = l and m.user_id = auth.uid()) $$;
grant execute on function private.owns_monitor(uuid), private.watches_listing(uuid) to authenticated, service_role;
grant select, delete on public.monitored_listings to authenticated;
create policy own_read on public.monitored_listings for select to authenticated using (private.owns_monitor(monitored_product_id) or (select private.has_permission('customers.read')));
create policy own_delete on public.monitored_listings for delete to authenticated using (private.owns_monitor(monitored_product_id));
grant select, delete, insert (monitored_product_id, type, scope, listing_id, threshold_cents, threshold_pct, baseline, channels, cooldown_hours),
  update (type, scope, listing_id, threshold_cents, threshold_pct, baseline, channels, cooldown_hours, status, suspended_until) on public.monitoring_rules to authenticated;
create policy own_read on public.monitoring_rules for select to authenticated using (private.owns_monitor(monitored_product_id) or (select private.has_permission('customers.read')));
create policy own_insert on public.monitoring_rules for insert to authenticated with check (private.owns_monitor(monitored_product_id));
create policy own_update on public.monitoring_rules for update to authenticated using (private.owns_monitor(monitored_product_id)) with check (private.owns_monitor(monitored_product_id));
create policy own_delete on public.monitoring_rules for delete to authenticated using (private.owns_monitor(monitored_product_id));

-- Shared catalogue: entitled customers, plus anything a customer already watches.
grant select on public.products, public.retailers to authenticated;
create policy catalogue_read on public.products for select to authenticated using (true);
create policy catalogue_read on public.retailers for select to authenticated using (true);
grant select on public.product_listings to authenticated;
create policy listing_read on public.product_listings for select to authenticated using (private.watches_listing(id) or (select private.has_permission('operations.read'))
  or (match_status in ('matched', 'confirmed') and last_confirmed_at is not null and (select private.is_entitled(auth.uid()))));
grant select on public.price_observations to authenticated;
create policy observation_read on public.price_observations for select to authenticated using (private.watches_listing(listing_id) or (select private.has_permission('operations.read')));

-- Administrators read operational tables; changes go through audited functions.
do $$ declare x text; begin
  foreach x in array array['retailer_domains:operations.read', 'retailer_access_policies:operations.read', 'retailer_adapters:operations.read', 'product_identifiers:operations.read',
    'product_match_reviews:operations.read', 'monitoring_jobs:operations.read', 'price_validation_results:operations.read', 'extraction_diagnostics:operations.read',
    'extraction_metrics:operations.read', 'worker_heartbeats:operations.read', 'price_history_aggregates:operations.read', 'payment_events:billing.read', 'coupons:billing.read',
    'system_settings:system.read', 'feature_flags:system.read', 'administrator_audit_logs:security.read', 'security_events:security.read', 'legal_documents:system.read',
    'roles:security.read', 'permissions:security.read', 'role_permissions:security.read'] loop
    execute format('grant select on public.%I to authenticated', split_part(x, ':', 1));
    execute format('create policy admin_read on public.%I for select to authenticated using ((select private.has_permission(%L)))', split_part(x, ':', 1), split_part(x, ':', 2));
  end loop;
end $$;
create policy admin_plans_read on public.subscription_plans for select to authenticated using ((select private.has_permission('billing.read')));
