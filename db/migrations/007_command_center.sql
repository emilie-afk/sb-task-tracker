-- Command Center task integration (server/commandCenter.ts): one row per task creation request, keyed by the caller's
-- idempotency key, so a retried creation returns the original task instead of creating a second one.
-- Rollback: db/rollback/007_command_center.down.sql
create table command_center_requests (
  idempotency_key text primary key check (idempotency_key ~ '^[A-Za-z0-9_-]{16,80}$'),
  actor_user_id uuid not null references users(id) on delete restrict,   -- the mapped Task Tracker person who asked
  request_hash bytea not null,                                            -- sha256 of the normalised request
  task_id uuid references tasks(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index command_center_requests_task on command_center_requests (task_id);
