/* ============================================================================
   GET /api/tasks/mine: whose work is whose, decided once.
   ----------------------------------------------------------------------------
   The /tasks pane and the MCP's my_work both read this, so the app and an
   assistant can never disagree about what is yours (docs/AGENT-IDENTITIES.md).

     mine       tasks assigned to you, on any board you can see; and for a
                person, the tasks in their inbox assigned to nobody, which
                are theirs by being there
     delegated  for a person, tasks assigned to one of their agents and not
                to them: handed off, still worth watching

   An agent's work is only what it was given. Being on a board, its owner's
   inbox included, never makes a task its own.

   Open and finished alike (the pane folds the finished away), never deleted,
   and only on boards the viewer can see at all; the client reads the tasks
   themselves from those boards, so access is the board routes' as usual.
   ========================================================================== */

import type { MyWork, ReadyTask, Viewer } from "@/domain/types";
import { boardsFor } from "../access";
import type { Env } from "../env";
import { json } from "../http";
import { dispositionSql } from "../repo/eligibility";

export async function getMyWork(env: Env, viewer: Viewer): Promise<Response> {
  const boards = await boardsFor(env.DB, viewer);
  const work: MyWork = { mine: [], delegated: [] };
  if (boards.length === 0) return json(work);

  const me = viewer.user.id;
  const agent = !!viewer.agent;
  const inbox = agent ? null : (boards.find((b) => b.isInbox)?.id ?? null);
  const ids = boards.map((b) => b.id);
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.board_id,
            EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?1) AS assigned_me,
            EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id) AS assigned_any,
            EXISTS (SELECT 1 FROM task_assignees a JOIN users u ON u.id = a.user_id
                     WHERE a.task_id = t.id AND u.owner_id = ?1) AS assigned_my_agent
       FROM tasks t
      WHERE t.deleted_at IS NULL AND t.board_id IN (${ids.map((_, i) => `?${i + 2}`).join(",")})
      ORDER BY t.created_at`,
  )
    .bind(me, ...ids)
    .all<{ id: string; board_id: string; assigned_me: number; assigned_any: number; assigned_my_agent: number }>();

  for (const row of results) {
    const ref = { taskId: row.id, boardId: row.board_id };
    if (row.assigned_me || (row.board_id === inbox && !row.assigned_any)) work.mine.push(ref);
    else if (!agent && row.assigned_my_agent) work.delegated.push(ref);
  }
  return json(work);
}

/* ---------------------------------------------------------------- ready -- */

/**
 * GET /api/tasks/ready: the caller's tasks that can be started now (COPL-86).
 * Assigned to the caller, on a board it is on, and ready by the one rule for
 * it (domain/eligibility.ts, COPL-291): in a todo stage, not a milestone (a
 * checkpoint, not work), no live claim, no merge place that still stands,
 * every task it depends on closed (for code, merged: COPL-78), and not a
 * parent following its children. What the daemon pulls besides its inbox,
 * so work an agent gave itself, or work whose dependencies just closed,
 * starts without anyone saying so. Copland decides whether work may start;
 * the daemon only asks.
 *
 * A story is a lane (COPL-227, board doc orchestration): one run takes the
 * story and does its tasks in turn, so a task whose parent is an open story
 * the caller is assigned to is not offered on its own; the story is. When
 * the caller isn't on the story, its daemon won't run that lane, and the
 * task is offered as any other, so it can't get stuck. Tasks under an epic,
 * or with no parent, are offered as ever.
 *
 * So is a merge continuation (COPL-293): a task, a lane's story most often,
 * queued for its repo's merge lock whose turn has come (merge_due). It is
 * in an active stage, nobody is on it (its daemon let the job go when it
 * queued), and it is offered with `resume`, so whichever of the agent's
 * boxes is on starts it from its branch and its handoff, after a restart
 * or a switch of box too. Only the one rule says when: in todo it is
 * ready, in an active stage only with its turn come.
 *
 * The joins narrow it to the caller's open tasks in todo and active stages
 * first, by index, so the rule's reads are asked only of those.
 */
export async function getReady(env: Env, viewer: Viewer, url?: URL): Promise<Response> {
  const after = url?.searchParams.get("after") ?? null;
  const [afterAt, afterId] = after && after.includes("|") ? [after.slice(0, after.lastIndexOf("|")), after.slice(after.lastIndexOf("|") + 1)] : ["", ""];
  const { results } = await env.DB.prepare(
    `SELECT t.id, b.key || '-' || t.number AS key, t.board_id, t.updated_at, s.category = 'active' AS resume, t.created_at
       FROM tasks t
       JOIN boards b ON b.id = t.board_id AND b.archived_at IS NULL
       JOIN board_members m ON m.board_id = t.board_id AND m.user_id = ?1
       JOIN stages s ON s.id = t.stage_id AND s.category IN ('todo', 'active')
      WHERE t.deleted_at IS NULL AND t.completed_at IS NULL
        AND EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = t.id AND a.user_id = ?1)
        ${after ? "AND (t.created_at > ?2 OR (t.created_at = ?2 AND t.id > ?3))" : ""}
        AND (${dispositionSql("?1")}) IN ('ready', 'merge_due')
      ORDER BY t.created_at, t.id
      LIMIT ${READY_PAGE}`,
  )
    .bind(viewer.user.id, ...(after ? [afterAt, afterId] : []))
    .all<{ id: string; key: string; board_id: string; updated_at: string; resume: number; created_at: string }>();
  const ready: ReadyTask[] = results.map((r) => ({ id: r.id, key: r.key, boardId: r.board_id, updatedAt: r.updated_at, resume: r.resume === 1 }));
  const last = results.length === READY_PAGE ? results[results.length - 1] : null;
  return json({ tasks: ready, next: last ? `${last.created_at}|${last.id}` : null });
}

/**
 * Ready tasks per page. A daemon that passes over a whole page (work its
 * machine can't push, a task it already ran unchanged) reads the next with
 * `after` (the page's `next`), so work further down is never starved by work
 * at the top that can't start (COPL-294).
 */
export const READY_PAGE = 50;
