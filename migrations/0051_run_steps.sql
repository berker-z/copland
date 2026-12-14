-- ============================================================================
-- What a run is doing, live (COPL-277, COPL-278; routes/runs.ts postRunSteps).
-- ----------------------------------------------------------------------------
-- A run's launcher (the daemon, reading its runtime's output as it streams)
-- or the run's own heartbeat reports each step it takes: the tool and what
-- on, in one short line, never output or contents. Kept on the run itself,
-- so every read that already has the run row (GET /api/runs/:id, /api/wired)
-- reads no more rows for it:
--
-- step_tool, step_target, step_at: the newest step, or null before the first.
-- steps: the last 20 as a JSON array of { tool, target, at }, oldest first.
-- live_usage: what the run has cost so far, as a finish's usage (COPL-71),
--   JSON, from the launcher's latest report; null until it sends one. The
--   finish's usage stays the final word.
-- steps_told_at: when its owner's tabs were last told, so a burst of steps
--   tells them at most once every few seconds (STEP_TELL_MS).
-- ============================================================================

ALTER TABLE runs ADD COLUMN step_tool TEXT;
ALTER TABLE runs ADD COLUMN step_target TEXT;
ALTER TABLE runs ADD COLUMN step_at TEXT;
ALTER TABLE runs ADD COLUMN steps TEXT;
ALTER TABLE runs ADD COLUMN live_usage TEXT;
ALTER TABLE runs ADD COLUMN steps_told_at TEXT;
