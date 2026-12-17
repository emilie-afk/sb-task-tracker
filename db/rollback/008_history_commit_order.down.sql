drop index if exists task_history_tx;
alter table task_history drop column if exists tx;
delete from schema_migrations where name = '008_history_commit_order.sql';
