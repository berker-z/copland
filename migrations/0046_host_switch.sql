-- ============================================================================
-- Which box runs each agent (COPL-263, part of COPL-262; routes/hosts.ts).
-- ----------------------------------------------------------------------------
-- Every box (a daemon reporting for an agent) is off until its owner turns
-- it on, existing ones included, and at most one of an agent's boxes is on:
-- turning one on turns the agent's others off in the same write. A box
-- that is off is held: its daemon polls and keeps its socket but starts no
-- run, and POST /api/runs refuses an agent's run from it (host_off).
-- ============================================================================

ALTER TABLE agent_hosts ADD COLUMN enabled INTEGER NOT NULL DEFAULT 0;
