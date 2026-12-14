/* ============================================================================
   Desk's agent (COPL-252, migrations/0041_desk.sql): "<handle>/desk", the
   identity the Desk chat acts as (desk.ts, COPL-253).
   ----------------------------------------------------------------------------
   On for every person (COPL-256): made when they first open the app
   (desk.ts deskOn), and an ordinary agent after that: no grants (so none
   of the owner's notes unless they tick them on its page; the calendar it
   always reads, COPL-257, DESK_GRANTS in domain/types.ts), work
   only from its owner, and the role cap on every board (access.ts). It is
   on every board its owner is on, as an editor capped at the owner's own
   role there: joined when the app opens, when the owner makes a board or is
   added to one, and put back if it was taken off. Pausing it in settings
   stops Desk; deleting it makes a fresh one the next time the app opens.

   It has no tokens. The Desk object builds its viewer straight from this
   row (deskViewer), so runs and claims, which hang off a token, are out of
   its reach, as they should be: Desk steers, it doesn't execute.
   ========================================================================== */

import type { DeskInboxItem } from "@/domain/desk";
import type { Viewer } from "@/domain/types";
import { conflict, forbidden } from "../http";
import type { Changes } from "../live";
import { agentContext, createAgent } from "./agents";
import { boardAudience } from "./boards";
import { findUserById, rowToUser, type UserRow } from "./users";

export const DESK_NAME = "desk";
export const DESK_DESCRIPTION =
  "Desk: the chat in the Copland app. It reads your boards, comments, moves cards and messages your agents when you ask it to there, and proposes new cards for you to approve. It never runs code.";

const LIVE_DESK = `SELECT u.* FROM users u JOIN agents a ON a.user_id = u.id
  WHERE u.owner_id = ?1 AND a.desk = 1 AND u.disabled_at IS NULL`;

/** The person's live Desk agent, or null when they have none yet. */
export async function findDesk(db: D1Database, ownerId: string): Promise<UserRow | null> {
  return db.prepare(LIVE_DESK).bind(ownerId).first<UserRow>();
}

/**
 * The person's Desk agent, made now if they have none: "<handle>/desk",
 * marked as Desk, no grants, work from its owner. Refused when the name is
 * one of their own agents' already, rather than taking that agent over.
 */
export async function ensureDesk(db: D1Database, owner: UserRow): Promise<UserRow> {
  if (owner.kind !== "person") throw forbidden("Only people have a Desk");
  const found = await findDesk(db, owner.id);
  if (found) return found;
  let id: string;
  try {
    id = await createAgent(db, owner, DESK_NAME, DESK_DESCRIPTION);
  } catch (error) {
    /* Two first uses at once: the other one made it. */
    const raced = await findDesk(db, owner.id);
    if (raced) return raced;
    if (error instanceof Error && /already have an agent/.test(error.message)) {
      throw conflict(`Desk acts as \`${owner.handle}/${DESK_NAME}\`, and you already have an agent called \`${DESK_NAME}\`. Rename it in settings › agents to use Desk.`);
    }
    throw error;
  }
  await db.prepare(`UPDATE agents SET desk = 1 WHERE user_id = ?1`).bind(id).run();
  const row = await findUserById(db, id);
  if (!row) throw new Error("Desk's agent vanished as it was made");
  return row;
}

/**
 * Put Desk on every board of the owner's it isn't on (not archived), as an
 * editor; the role cap holds it at the owner's role. Returns the boards it
 * joined. desk_boards still records each join, though nothing reads it now.
 */
export async function joinDeskBoards(db: D1Database, desk: UserRow, changes: Changes): Promise<string[]> {
  if (!desk.owner_id) return [];
  const { results } = await db
    .prepare(
      `SELECT m.board_id FROM board_members m JOIN boards b ON b.id = m.board_id AND b.archived_at IS NULL
        WHERE m.user_id = ?1
          AND NOT EXISTS (SELECT 1 FROM board_members d WHERE d.user_id = ?2 AND d.board_id = m.board_id)`,
    )
    .bind(desk.owner_id, desk.id)
    .all<{ board_id: string }>();
  const boards = results.map((r) => r.board_id);
  if (!boards.length) return [];
  await db.batch(
    boards.flatMap((board) => [
      db.prepare(`INSERT OR IGNORE INTO board_members (board_id, user_id, role) VALUES (?1, ?2, 'editor')`).bind(board, desk.id),
      db.prepare(`INSERT OR IGNORE INTO desk_boards (agent_id, board_id) VALUES (?1, ?2)`).bind(desk.id, board),
    ]),
  );
  changes.notify([desk.owner_id], "agents");
  for (const board of boards) changes.board(await boardAudience(db, board), { board }, "boards");
  return boards;
}

/** The person's Desk onto the boards they are on, if they have one: after they make or join a board. */
export async function deskJoins(db: D1Database, ownerId: string, changes: Changes): Promise<void> {
  const desk = await findDesk(db, ownerId);
  if (desk) await joinDeskBoards(db, desk, changes);
}

/**
 * Desk's viewer: its agent, with its owner and grants, and no token. Null
 * when it may not act (paused, or its owner disabled), like a paused
 * agent's tokens.
 */
export async function deskViewer(db: D1Database, desk: UserRow): Promise<Viewer | null> {
  const agent = await agentContext(db, desk);
  return agent ? { user: rowToUser(desk), agent } : null;
}

/**
 * Desk's work queue (COPL-281): every unread item in its inbox, oldest
 * first, with what the object needs to act on it or tell it as news
 * (domain/desk.ts deskAsked, deskNewsText). No cursor and no cap: an item
 * stays here until Desk has dealt with it and marked it read, so anything
 * that came in while Desk was down is still done.
 */
export async function deskInbox(db: D1Database, deskId: string): Promise<DeskInboxItem[]> {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.created_at AS at, i.kind, i.task_id, u.handle AS actor, i.actor_id, b.key, t.number,
              COALESCE(m.text, c.text) AS text, i.message_id
         FROM inbox_items i JOIN users u ON u.id = i.actor_id
         LEFT JOIN messages m ON m.id = i.message_id LEFT JOIN comments c ON c.id = i.comment_id
         LEFT JOIN tasks t ON t.id = i.task_id LEFT JOIN boards b ON b.id = t.board_id
        WHERE i.user_id = ?1 AND i.read_at IS NULL
        ORDER BY i.created_at, i.id`,
    )
    .bind(deskId)
    .all<DeskInboxItem>();
  return results;
}

/** Mark these of Desk's inbox items read, once dealt with. */
export async function markDeskRead(db: D1Database, deskId: string, ids: string[], at: string): Promise<void> {
  if (!ids.length) return;
  await db
    .prepare(`UPDATE inbox_items SET read_at = ?3 WHERE user_id = ?1 AND id IN (SELECT value FROM json_each(?2)) AND read_at IS NULL`)
    .bind(deskId, JSON.stringify(ids), at)
    .run();
}
