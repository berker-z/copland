-- The branch a PR merges into, from the webhook's pull_request.base.ref
-- (COPL-239). A lane's stacked PR targets the branch of the task below it,
-- and drift measures it against that branch until GitHub retargets it to
-- the default branch. NULL: not known yet (rows from before this), read as
-- the default branch. Branch rows leave it NULL.
ALTER TABLE task_code ADD COLUMN base_ref TEXT;
