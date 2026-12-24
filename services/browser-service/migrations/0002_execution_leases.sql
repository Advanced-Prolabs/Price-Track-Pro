-- Execution leasing.
--
-- The executor claims queued executions and holds a lease while a browser is
-- running, exactly like the scheduler does for monitors. Without these columns
-- a crashed executor could leave an execution "running" forever.
alter table monitor_executions add column if not exists lease_owner text;
alter table monitor_executions add column if not exists lease_expires_at timestamptz;

create index if not exists monitor_executions_lease_idx
  on monitor_executions (lease_expires_at)
  where status = 'running';

comment on column monitor_executions.lease_owner is 'Worker identity executing this run.';
comment on column monitor_executions.lease_expires_at is 'UTC time after which an abandoned run may be recovered.';
