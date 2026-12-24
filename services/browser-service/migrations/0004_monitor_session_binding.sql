-- Monitor ownership and per-execution session recording.
--
-- Two gaps remained after 0003:
--
--   * a monitor had no owner, so "does this session belong to the person who
--     registered this monitor?" could not be answered. A binding must be
--     authorised: an arbitrary session id must not be assignable;
--   * an execution did not record which session it ran through, so "record the
--     session used for every execution" was not observable.
--
-- Both columns are nullable so existing rows remain valid and a monitor that
-- was never bound to a session keeps working exactly as before (ephemeral
-- context).

alter table monitor_jobs add column if not exists owner_id text;

-- The session an execution actually used. Null when the run was ephemeral or
-- no session was bound. Deliberately no FK cascade: the execution history must
-- survive a session being retired and cleaned up, so this is a plain text
-- column with an index rather than a reference that could null it out.
alter table monitor_executions add column if not exists session_id text;

create index if not exists monitor_jobs_owner_idx
  on monitor_jobs (owner_id)
  where owner_id is not null;

create index if not exists monitor_executions_session_idx
  on monitor_executions (session_id)
  where session_id is not null;

comment on column monitor_jobs.owner_id is 'Authenticated API key fingerprint that registered this monitor. Used to authorise session binding.';
comment on column monitor_executions.session_id is 'Browser session the execution ran through, when one was bound.';
