-- Completed-work feed for Command Center (server/commandCenter.ts, GET /command-center/v1/work-log).
-- Each history row records the id of the transaction that wrote it. The feed reads only rows written by transactions
-- that have finished (below the oldest transaction still running), ordered by transaction then row, so a change that
-- commits late is never skipped by a cursor that has already moved past its row id.
-- Existing rows all get this migration's transaction id; they keep their relative order through the row id.
-- Rollback: db/rollback/008_history_commit_order.down.sql
alter table task_history add column tx xid8 not null default pg_current_xact_id();
create index task_history_tx on task_history (tx, id);
