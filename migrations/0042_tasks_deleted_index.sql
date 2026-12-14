-- Deleted tasks by when (COPL-113). The cron purges tasks deleted over 30
-- days ago; without this it would read every task to find the few that
-- are. Partial, so it holds only deleted tasks.
CREATE INDEX tasks_deleted ON tasks(deleted_at) WHERE deleted_at IS NOT NULL;
