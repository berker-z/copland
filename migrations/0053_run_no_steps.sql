-- ============================================================================
-- A run whose launcher can't report steps (COPL-312; routes/runs.ts postRun).
-- ----------------------------------------------------------------------------
-- The daemon learns a run's steps from its runtime's live output, which for
-- Claude Code needs `--output-format stream-json --verbose`. A launcher whose
-- command can't give them says so when it starts the run (`steps: false`),
-- and such a run never reads as stuck for having sent no step (runStuck);
-- the app says "steps not reported" instead.
--
-- no_steps: 1 when its launcher said its runtime can't report steps.
-- ============================================================================

ALTER TABLE runs ADD COLUMN no_steps INTEGER NOT NULL DEFAULT 0;
