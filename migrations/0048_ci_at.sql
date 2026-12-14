-- ============================================================================
-- When the CI a task's code shows started (COPL-269; routes/github.ts onCi).
-- ----------------------------------------------------------------------------
-- ci_at is the start of the check suite (or the time of the commit status)
-- whose report set task_code.ci. A report that started before it arrives
-- late and says nothing new: a run that a newer one superseded doesn't turn
-- a green commit red. A new head forgets it along with ci.
-- ============================================================================

ALTER TABLE task_code ADD COLUMN ci_at TEXT;
