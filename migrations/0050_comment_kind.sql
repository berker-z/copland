-- Comments people don't need in their inbox (COPL-275).
--
-- kind: a drift notice is kept as a comment on the task so the thread shows
-- it, but it is Copland's, not the person's who connected the repo: kind
-- 'drift' says so. author_id stays that person, for the foreign key and the
-- record, and nothing shows it as theirs. A plain comment has no kind, and
-- a handoff needs none: its first line says what it is.
--
-- run_id: the run that wrote it, as events keep it, so a folded handoff can
-- say "handoff from run 8f31". Empty for comments from before.
ALTER TABLE comments ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind = 'drift');
ALTER TABLE comments ADD COLUMN run_id TEXT;
