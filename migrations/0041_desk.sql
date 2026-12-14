-- ============================================================================
-- Desk's agent (COPL-252, part of the Desk proof of concept, COPL-246).
-- ----------------------------------------------------------------------------
-- Desk is the chat in the app: a small model that reads the owner's boards,
-- comments, moves cards and messages their agents. It acts as an agent of
-- its own, "<handle>/desk", made the first time the owner uses Desk
-- (repo/desk.ts). agents.desk marks that agent, so a renamed Desk is still
-- found and a person's own agent called "desk" from before is never taken
-- for it. At most one live Desk per person, which repo/desk.ts keeps.
--
-- desk_boards lists the boards Desk was put on, once each. Desk joins the
-- owner's boards when it is made and the ones they join later, but never a
-- board it was put on before: an owner who takes Desk off a board keeps it
-- off. Dropping the Desk PoC drops this table and leaves the column at 0.
-- ============================================================================

ALTER TABLE agents ADD COLUMN desk INTEGER NOT NULL DEFAULT 0 CHECK (desk IN (0, 1));

CREATE TABLE desk_boards (
  agent_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  board_id  TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, board_id)
);
