-- COPL-271's first cut linked the default branch to every task its pushed
-- commits named, so each merged PR put `main` on its tasks as a branch.
-- Commit messages only link a branch that isn't the default one now; these
-- rows (the only branch rows that come from a commit's mention) go.
DELETE FROM task_code WHERE kind = 'branch' AND ref = 'mentions' AND name IN ('main', 'master');
