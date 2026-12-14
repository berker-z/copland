-- ============================================================================
-- One merge at a time per repo (COPL-230; board doc orchestration, section 4).
-- ----------------------------------------------------------------------------
-- merge_turns: a task's place on a repo's merge lock. The row with
-- held_since set holds it (at most one per repo), through run_id, the run
-- that took it; the rest wait, first come first served by queued_at. A
-- place belongs to the task (a lane's story, or a lone task), not the run,
-- so a queued lane can hand off and its next session keeps the place.
--
-- Nothing expires on a clock here: domain/mergeLock.ts drops a holder whose
-- run is no longer live or that held past its ceiling, and a waiting task
-- whose turn (turn_since) came and went untaken, whenever the repo's lock is
-- read or written.
-- ============================================================================

CREATE TABLE merge_turns (
  repo TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  queued_at TEXT NOT NULL,
  held_since TEXT,
  turn_since TEXT,
  PRIMARY KEY (repo, task_id)
);

CREATE UNIQUE INDEX merge_turns_holder ON merge_turns(repo) WHERE held_since IS NOT NULL;
CREATE INDEX merge_turns_task ON merge_turns(task_id);
CREATE INDEX merge_turns_run ON merge_turns(run_id) WHERE run_id IS NOT NULL;
