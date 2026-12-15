-- ============================================================================
-- A published plan, remembered so a retry doesn't publish it twice (COPL-303).
-- ----------------------------------------------------------------------------
-- POST /api/boards/:id/plans (routes/plans.ts) writes a whole plan (an epic
-- or an existing parent, its stories, their tasks) in one batch, and this
-- row in the same batch. plan_key is the caller's idempotency key, or a hash
-- of the plan itself when it sent none, so the same plan sent again by the
-- same principal on the same board within a day returns what the first one
-- made instead of making it again. task_ids maps the plan's temporary ids to
-- the tasks it created, as JSON. The primary key is what stops two copies
-- sent at once: the second batch fails on it, writes nothing, and is
-- answered with the first's result.
-- ============================================================================

CREATE TABLE plans (
  board_id   TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  actor_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_key   TEXT NOT NULL,
  task_ids   TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (board_id, actor_id, plan_key)
);
