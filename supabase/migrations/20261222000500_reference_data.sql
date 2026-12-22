-- Reference data. Prices and limits are starting suggestions and are changed in the admin area.
insert into public.permissions values
 ('customers.read', 'View customer accounts'), ('customers.write', 'Suspend, reinstate and change customer accounts'), ('support.read', 'View support requests'), ('support.write', 'Answer support requests'),
 ('billing.read', 'View plans, payments and revenue'), ('billing.write', 'Change plans, coupons and refunds'), ('operations.read', 'View retailers, jobs and prices'), ('operations.write', 'Change retailers, jobs and price reviews'),
 ('system.read', 'View health and settings'), ('system.write', 'Change settings and feature flags'), ('security.read', 'View roles, audit and security events'), ('security.write', 'Grant and remove roles');
insert into public.roles values
 ('super_admin', 'Super Administrator', 'Full access'), ('operations_admin', 'Operations Administrator', 'Retailers, products, jobs and prices'), ('support', 'Customer Support', 'Customers and support requests'),
 ('billing_admin', 'Billing Administrator', 'Plans, payments and refunds'), ('technical_admin', 'Technical Administrator', 'System health and settings'), ('auditor', 'Read-only Auditor', 'Read access to everything');
insert into public.role_permissions select 'super_admin', code from public.permissions;
insert into public.role_permissions select 'auditor', code from public.permissions where code like '%.read';
insert into public.role_permissions values ('operations_admin', 'operations.read'), ('operations_admin', 'operations.write'), ('operations_admin', 'system.read'), ('support', 'customers.read'), ('support', 'customers.write'),
 ('support', 'support.read'), ('support', 'support.write'), ('billing_admin', 'billing.read'), ('billing_admin', 'billing.write'), ('billing_admin', 'customers.read'),
 ('technical_admin', 'system.read'), ('technical_admin', 'system.write'), ('technical_admin', 'operations.read'), ('technical_admin', 'security.read');

insert into public.subscription_plans (code, name, description, price_cents, max_products, max_listings_per_product, min_interval_minutes, sms_per_month, history_days, features, is_trial, sort_order) values
 ('trial', 'Free trial', '30 days, no card needed', 0, 5, 3, 1440, 0, 90, '{comparison}', true, 0),
 ('basic', 'Basic', 'For a few things you want to buy', 499, 10, 3, 1440, 0, 180, '{comparison}', false, 1),
 ('pro', 'Pro', 'More products, faster checks and SMS', 999, 50, 6, 720, 30, 365, '{comparison,advanced_rules}', false, 2),
 ('premium', 'Premium', 'The highest limits and priority checks', 1999, 200, 10, 360, 100, 3650, '{comparison,advanced_rules,priority}', false, 3);

insert into public.system_settings (key, value, description) values
 ('trials_enabled', 'true', 'New customers can start a free trial'), ('trial_days', '30', 'Length of a free trial in days'), ('monitoring_enabled', 'true', 'Scheduled price checks run'),
 ('max_concurrent_jobs', '10', 'Price checks that may run at once across all workers'), ('admin_requires_mfa', 'true', 'Administrators must sign in with a second factor'), ('maintenance_mode', 'false', 'Show the maintenance page to customers');
insert into public.feature_flags (key, enabled, description) values ('ai_assist', false, 'Use AI to help classify products. It can never supply a price');
insert into public.legal_documents (kind, version, status) values ('terms', '0.1-draft', 'draft'), ('privacy', '0.1-draft', 'draft'), ('acceptable_use', '0.1-draft', 'draft');

-- Terms and robots rules for each retailer still need a person to review them, so none is marked allowed.
with r(name, domain, adapter) as (values ('JB Hi-Fi', 'jbhifi.com.au', 'jbhifi'), ('The Good Guys', 'thegoodguys.com.au', 'thegoodguys'), ('Harvey Norman', 'harveynorman.com.au', 'harveynorman'),
  ('Bing Lee', 'binglee.com.au', 'binglee'), ('Appliances Online', 'appliancesonline.com.au', 'appliancesonline')),
 ins as (insert into public.retailers (name, homepage, is_curated, known_issues) select name, 'https://www.' || domain, true, 'Not yet checked against the live site' from r returning id, name),
 d as (insert into public.retailer_domains select r.domain, ins.id from r join ins using (name)),
 p as (insert into public.retailer_access_policies (retailer_id) select id from ins)
insert into public.retailer_adapters (retailer_id, adapter_id, version) select ins.id, r.adapter, '1.0.0' from r join ins using (name);
