-- ============================================================================
-- Turning a box off asks its runs to hand off (COPL-264, part of COPL-262;
-- routes/hosts.ts putAgentHost, routes/runs.ts).
-- ----------------------------------------------------------------------------
-- When an owner turns off the box an agent's supervised run is going on
-- (directly, or by turning another of the agent's boxes on), the run is
-- asked to hand off at its next clean point: handoff_asked_at is when, and
-- stop_at is that plus 15 minutes, past which GET /api/runs/:id tells its
-- daemon to stop it. Copland never stops anything itself. handoff_told_at
-- is when the run's heartbeat news carried the ask, so it is told once.
-- Turning the box back on withdraws the ask: all three go back to null.
-- ============================================================================

ALTER TABLE runs ADD COLUMN handoff_asked_at TEXT;
ALTER TABLE runs ADD COLUMN stop_at TEXT;
ALTER TABLE runs ADD COLUMN handoff_told_at TEXT;
