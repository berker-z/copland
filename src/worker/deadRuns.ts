/* ============================================================================
   Dead runs put their tasks back (COPL-97).
   ----------------------------------------------------------------------------
   Claiming moves a task to an active stage. When the supervised run that
   claimed it dies, the claim goes with it, but the stage would stay: the
   task reads as under way with nobody on it, and GET /api/tasks/ready, which
   offers todo work only, never offers it again. So whatever ends a
   supervised run also moves the tasks it held, by how it died
   (domain/runs.ts returnTo):

     failed       back to the first todo stage, for the next run; the third
                  dead run in a row goes to blocked instead, with a comment
                  that @mentions the agent's owner
     stale        the same: nobody heard from it for its lease
     interrupted  back to todo, no strike: its launcher shut down or reloaded
     cancelled    to the first backlog stage: a person stopped it

   A run ends two ways. Its launcher finishes it (POST /api/runs/:id/finish,
   which the daemon calls when the runtime exits or is stopped), or nobody
   does, because the launcher or its machine went away: then the sweep, on
   the Worker's cron, ends runs past their lease as failed. The worktree a
   dead run leaves is the daemon's, and the next run on the task resumes it.

   Silence isn't always the run's (COPL-148). When Copland itself is down
   (D1 out of its daily quota, say), no run can be heard from, and the first
   sweep after it comes back ends every run that was going. The server can't
   tell those from runs whose machine died: it could write nothing while it
   was down, so all it has is the same quiet. The launcher can, so it keeps
   trying to finish a run until Copland answers, and a finish that lands on
   a run the sweep ended (runs.swept_at) replaces the sweep's "failed" with
   the launcher's ending. strikesOf reads stored endings, so a run that
   really completed stops counting as a strike from then on. The tasks the
   sweep put back stay where it put them: a run may have taken them since.

   Only a task still as the run left it moves: open, in an active stage,
   still assigned to the run's principal, with no live claim by another run.
   Anything else means someone has moved on, and their word stands. The move
   is a patchTask as the run's principal, so access, parents following,
   claims and live updates are the ordinary ones, and the history says why
   in its `via`. Interactive runs (chat sessions) put nothing back: a person
   closing a chat is not a crash, and their task is theirs to move.

   Messages need no putting back (COPL-124): a dead run's message claims
   end with it, and the message, still unread, waits for the next run.
   ========================================================================== */

import { leaseFor, returnTo, shortRunId, strikesOf, type RunDeath, type RunEnding } from "@/domain/runs";
import type { Viewer } from "@/domain/types";
import type { Env } from "./env";
import { HttpError } from "./http";
import { Changes } from "./live";
import { agentContext } from "./repo/agents";
import { dispositionSql } from "./repo/eligibility";
import { findTask, listStages } from "./repo/tasks";
import { findUserById, rowToUser } from "./repo/users";
import { postComment } from "./routes/comments";
import { releaseRunLocks } from "./routes/mergeLock";
import { patchTask } from "./routes/tasks";
import { asVia } from "./tokens";

/** The tasks a run holds a claim row on, live or lapsed: what it may leave behind. */
export async function claimedBy(db: D1Database, runId: string): Promise<string[]> {
  const { results } = await db.prepare(`SELECT task_id FROM task_claims WHERE run_id = ?1`).bind(runId).all<{ task_id: string }>();
  return results.map((r) => r.task_id);
}

/** How a run's ending reads for its tasks: a finish says it; an interrupted cancel is the launcher's, not a person's. */
export function deathOf(status: RunEnding, interrupted: boolean): RunDeath | null {
  if (status === "completed") return null;
  if (status === "cancelled") return interrupted ? "interrupted" : "cancelled";
  return "failed";
}

/** How a put-back move is signed in the history ("via Copland: run 8f31 failed"), and told apart from a person's. */
const VIA = "Copland: run";

const HOW: Record<RunDeath, string> = {
  failed: "failed",
  stale: "went quiet",
  cancelled: "was stopped",
  interrupted: "was interrupted",
};

/** How long an agent's task may sit in an active stage with no run or session on it before the sweep returns it (COPL-260). */
export const STRANDED_MS = 60 * 60 * 1000;
/** Tasks returned per sweep. */
const STRANDED_BATCH = 20;

/** The agent a task is assigned to (the first by id when there are several): whose work it is, for the sweep. */
const AGENT_OF = `(SELECT a.user_id FROM task_assignees a JOIN users u ON u.id = a.user_id
                    WHERE a.task_id = t.id AND u.kind = 'agent' ORDER BY a.user_id LIMIT 1)`;

/**
 * Stranded: open, in an active stage, assigned to an agent and to no person
 * (a person's task in progress needs no claim, and is theirs to move),
 * unchanged since `?1`, no claim on it live or lapsed since then, and
 * abandoned by the one rule for why work waits (domain/eligibility.ts,
 * COPL-291): no merge place that still stands, not a lane's task, not a
 * parent following its children, not waiting for review. For task `t` in
 * stage `s`.
 */
const STRANDED = `s.category = 'active' AND t.deleted_at IS NULL AND t.completed_at IS NULL AND t.updated_at < ?1
  AND EXISTS (SELECT 1 FROM task_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = t.id AND u.kind = 'agent')
  AND NOT EXISTS (SELECT 1 FROM task_assignees a JOIN users u ON u.id = a.user_id WHERE a.task_id = t.id AND u.kind = 'person')
  AND NOT EXISTS (SELECT 1 FROM task_claims c WHERE c.task_id = t.id AND c.claimed_until > ?1)
  AND (${dispositionSql(AGENT_OF)}) = 'abandoned'`;

/**
 * The sweep's move, guarded (routes/tasks.ts patchTask): it lands only if
 * the task is still stranded, and unchanged since it was found, inside the
 * write's own batch. A run that claimed it, a person who moved or closed it,
 * a merge place or a PR that came meanwhile: any of them and nothing moves.
 */
function strandedGuard(db: D1Database, taskId: string, updatedAt: string, quiet: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO task_claims (task_id, run_id, user_id, claimed_until)
       SELECT ?2, NULL, NULL, NULL WHERE NOT EXISTS (
         SELECT 1 FROM tasks t JOIN stages s ON s.id = t.stage_id WHERE t.id = ?2 AND t.updated_at = ?3 AND ${STRANDED})`,
    )
    .bind(quiet, taskId, updatedAt);
}

/**
 * Agent work left in an active stage with nobody on it goes back to todo
 * (COPL-260). putBack covers a supervised run that dies; nothing covered a
 * run or chat session that ended normally, or let go, with its task still
 * active: a story claimed to be planned and then released, say. Such a task
 * is never offered again, since GET /api/tasks/ready offers todo work only,
 * and a story's tasks are its lane's alone; COPL-228 and COPL-229 sat in
 * doing for seven weeks that way.
 *
 * What counts is STRANDED above (COPL-292). Deliberate waits stay where they
 * are through any number of sweeps: a review_first task, or a story one of
 * whose tasks is review_first, with its PR open (or on a board without
 * GitHub, where there is no PR to wait on); a lane's tasks, pushed on the
 * story's branch and waiting for its PR, which recover with their story and
 * never on their own; a parent following its children; and a lane queued
 * for its merge turn. A merge place that no longer stands (its holder dead
 * or past its ceiling, its turn come and gone) doesn't count, so a stale row
 * never keeps work from recovery. A review_first task whose PRs were all
 * closed unmerged waits for a person: they move it back to todo when it
 * should be done again, and the sweep never does it for them. One whose run
 * died before it opened a PR is abandoned and recovers like any other.
 *
 * Each goes to the board's first todo stage as its agent's change, signed
 * in the history, with a comment saying why. The move is guarded
 * (strandedGuard), so a task claimed, moved or closed after it was found is
 * left as it is. Run from the cron on the hour.
 */
export async function sweepStranded(env: Env, changes: Changes, now = new Date()): Promise<string[]> {
  const db = env.DB;
  const quiet = new Date(now.getTime() - STRANDED_MS).toISOString();
  /* From the active stages, few, into each board's tasks by its index (board_id, stage_id). */
  const { results } = await db
    .prepare(
      `SELECT t.id, t.updated_at, s.name AS stage, ${AGENT_OF} AS agent_id
         FROM stages s CROSS JOIN tasks t ON t.board_id = s.board_id AND t.stage_id = s.id
        WHERE ${STRANDED}
        LIMIT ?2`,
    )
    .bind(quiet, STRANDED_BATCH)
    .all<{ id: string; updated_at: string; stage: string; agent_id: string }>();
  const moved: string[] = [];
  for (const row of results) {
    const viewer = await principal(db, row.agent_id);
    const task = viewer && (await findTask(db, row.id));
    if (!viewer || !task) continue;
    const todo = (await listStages(db, task.boardId)).find((s) => s.category === "todo");
    if (!todo) continue;
    const via = "Copland: nobody on it";
    const move = new Request("https://copland.invalid/", { method: "PATCH", body: JSON.stringify({ stageId: todo.id }) });
    const text =
      `Back to ${todo.name}: this sat in ${row.stage} for over an hour with no run or session on it, and work there is never offered again. ` +
      `From ${todo.name}, the next run picks it up.`;
    const say = new Request("https://copland.invalid/", { method: "POST", body: JSON.stringify({ text }) });
    try {
      await asVia(via, () => patchTask(move, env, viewer, row.id, changes, strandedGuard(db, row.id, row.updated_at, quiet)));
      await asVia(via, () => postComment(say, env, viewer, row.id, changes));
      moved.push(task.key);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
  return moved;
}

/** The principal as a viewer, or null when it can no longer act (an agent paused, an owner disabled). */
async function principal(db: D1Database, userId: string): Promise<Viewer | null> {
  const row = await findUserById(db, userId);
  if (!row || row.disabled_at) return null;
  const viewer: Viewer = { user: rowToUser(row) };
  if (row.kind === "agent") {
    const agent = await agentContext(db, row);
    if (!agent) return null;
    viewer.agent = agent;
  }
  return viewer;
}

/**
 * The supervised runs that claimed this task since a person last touched it
 * themselves, newest first: the input to strikesOf. What a run did, and the
 * moves this module made, are not a person touching it, even when the run's
 * principal is a person.
 */
async function claimingRuns(db: D1Database, taskId: string): Promise<Array<"running" | RunEnding>> {
  const { results } = await db
    .prepare(
      `SELECT r.status FROM events e JOIN runs r ON r.id = e.run_id
        WHERE e.task_id = ?1 AND e.kind = 'task.claimed' AND r.kind = 'supervised'
          AND e.created_at > coalesce((SELECT max(p.created_at) FROM events p JOIN users u ON u.id = p.actor_id
                                        WHERE p.task_id = ?1 AND u.kind = 'person' AND p.run_id IS NULL
                                          AND coalesce(p.via, '') NOT LIKE '${VIA} %'), '')
        ORDER BY e.created_at DESC`,
    )
    .bind(taskId)
    .all<{ status: "running" | RunEnding }>();
  return results.map((r) => r.status);
}

/**
 * Put back what a supervised run held, now that it has ended (its status is
 * already stored), saying how it ended when its finish gave a reason
 * ("via Copland: run 8f31 failed (exit 1 after 3.8s)"). `tasks` were read before it ended, since ending it
 * deletes its claims. Moves that are refused (the principal lost the
 * editor role meanwhile) are skipped: the task stays where it is.
 */
export async function putBack(
  env: Env,
  run: { id: string; userId: string },
  death: RunDeath,
  tasks: string[],
  changes: Changes,
  reason: string | null = null,
): Promise<void> {
  if (!tasks.length) return;
  const db = env.DB;
  const viewer = await principal(db, run.userId);
  if (!viewer) return;
  const died = `${shortRunId(run.id)} ${HOW[death]}${reason ? ` (${reason})` : ""}`;
  const via = `${VIA} ${died}`;
  for (const taskId of tasks) {
    const task = await findTask(db, taskId);
    if (!task || task.completedAt || !task.assigneeIds.includes(run.userId)) continue;
    const stages = await listStages(db, task.boardId);
    if (stages.find((s) => s.id === task.stageId)?.category !== "active") continue;
    const claimed = await db
      .prepare(
        `SELECT 1 FROM task_claims c JOIN runs r ON r.id = c.run_id
          WHERE c.task_id = ?1 AND c.run_id != ?2 AND c.claimed_until > ?3 AND r.status = 'running'`,
      )
      .bind(taskId, run.id, new Date().toISOString())
      .first();
    if (claimed) continue;

    const strikes = death === "failed" || death === "stale" ? strikesOf(await claimingRuns(db, taskId)) : 0;
    let want = returnTo(death, strikes);
    if (want === "blocked" && !stages.some((s) => s.category === "blocked")) want = "todo";
    const stage = stages.find((s) => s.category === want);
    if (!stage) continue;

    const move = new Request("https://copland.invalid/", { method: "PATCH", body: JSON.stringify({ stageId: stage.id }) });
    try {
      await asVia(via, () => patchTask(move, env, viewer, taskId, changes));
      if (want === "blocked") {
        const owner = viewer.agent?.owner.handle ?? viewer.user.handle;
        const text =
          `@${owner} run ${died}, and that makes ${strikes} runs in a row that died on ${task.key} without finishing. ` +
          `It waits here instead of starting again, and whatever it left (a branch, a worktree) is kept. Move it back to todo once it can go on.`;
        const say = new Request("https://copland.invalid/", { method: "POST", body: JSON.stringify({ text }) });
        await asVia(via, () => postComment(say, env, viewer, taskId, changes));
      }
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
}

/**
 * The cron's sweep: end every supervised run past its lease as failed, and
 * put back what it held. The end is guarded on the run still running and
 * still quiet, so a launcher that finishes it, or a keepalive that lands, at
 * the same moment wins cleanly, and only whoever ended it puts tasks back.
 */
export async function sweepStaleRuns(env: Env, ctx: ExecutionContext): Promise<void> {
  const db = env.DB;
  const lapsed = new Date(Date.now() - leaseFor("supervised")).toISOString();
  const { results } = await db
    .prepare(`SELECT id, user_id FROM runs WHERE kind = 'supervised' AND status = 'running' AND last_seen_at <= ?1 LIMIT 100`)
    .bind(lapsed)
    .all<{ id: string; user_id: string }>();
  const changes = new Changes();
  for (const r of results) {
    const tasks = await claimedBy(db, r.id);
    /* Still quiet as it ends, so a keepalive that just landed keeps it running. */
    const [ended] = await db.batch([
      db
        .prepare(`UPDATE runs SET status = 'failed', ended_at = ?2, swept_at = ?2 WHERE id = ?1 AND status = 'running' AND last_seen_at <= ?3`)
        .bind(r.id, new Date().toISOString(), lapsed),
      db
        .prepare(`DELETE FROM task_claims WHERE run_id = ?1 AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status != 'running')`)
        .bind(r.id),
      /* Its messages go back to unclaimed, for the next run to take. */
      db
        .prepare(`DELETE FROM message_claims WHERE run_id = ?1 AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status != 'running')`)
        .bind(r.id),
    ]);
    if (!ended.meta.changes) continue;
    try {
      await putBack(env, { id: r.id, userId: r.user_id }, "stale", tasks, changes);
      await releaseRunLocks(db, changes, r.id);
    } catch (error) {
      console.warn(`putting back what run ${shortRunId(r.id)} held`, error);
    }
  }
  changes.publish(env, ctx, null);
}
