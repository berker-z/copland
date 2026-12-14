/* ============================================================================
   The merge lock (COPL-230, domain/mergeLock.ts, migrations/0045_merge_turns.sql).
   ----------------------------------------------------------------------------
     POST   /api/tasks/:id/merge-lock  { repo? } → MergeTake
     DELETE /api/tasks/:id/merge-lock  { repo? } → { released: boolean, lock: MergeLock }
     GET    /api/tasks/:id/merge-lock            → { locks: MergeLock[] }

   Taking it needs a live claim on the task, held by one of the caller's runs
   (a supervised run's own, or the interactive run of a chat session), and
   the editor role from requireBoard; runApi refuses a read-only token first.
   A lane takes it by its story, a lone task by itself. The repo is one of the
   task's board's repos; a board with one may leave it out.

   The holder is the run: when it finishes (finish, or the sweep finding it
   dead), its hold goes (releaseRunLocks) and the next in line's turn comes.
   A waiting place is the task's, so a queued lane that hands off keeps it.
   Taking again while holding renews nothing and costs nothing; taking while
   queued keeps the place. Whoever's turn comes hears it as a board change on
   that task, which wakes its daemon.

   Reading it needs only the viewer role: the locks of the task's board's
   repos that anyone holds or waits for. A repo on two boards has one lock,
   and a place on a board the caller isn't on reads as ELSEWHERE, with no
   task or handle.
   ========================================================================== */

import { mayTake, mergeLine, turnDue, type MergeLine, type MergeLock, type MergePlace, type MergeTake, type MergeTurnRow } from "@/domain/mergeLock";
import { INTERACTIVE_LEASE_MS, RUN_LEASE_MS } from "@/domain/runs";
import type { Viewer } from "@/domain/types";
import type { Env } from "../env";
import { badRequest, conflict, json, nowIso, readJson } from "../http";
import type { Changes } from "../live";
import { boardAudience, bumpStatement, taskChange, versionOf } from "../repo/boards";
import { LIVE_CLAIM } from "../repo/runs";
import { taskFor, taskIdOf } from "./tasks";

interface TurnRow {
  task_id: string;
  user_id: string;
  run_id: string | null;
  queued_at: string;
  held_since: string | null;
  turn_since: string | null;
  live: number;
  gone: number;
  key: string;
  handle: string;
  board_id: string;
}

type Turn = MergeTurnRow & { key: string; handle: string; boardId: string };

/** A repo's places, holders' run liveness included: one read. */
async function turnsOf(db: D1Database, repo: string): Promise<Turn[]> {
  const now = Date.now();
  const { results } = await db
    .prepare(
      `SELECT m.task_id, m.user_id, m.run_id, m.queued_at, m.held_since, m.turn_since, t.board_id,
              coalesce(r.status = 'running' AND r.last_seen_at > CASE r.kind WHEN 'interactive' THEN ?3 ELSE ?2 END, 0) AS live,
              (t.deleted_at IS NOT NULL OR t.completed_at IS NOT NULL
               OR NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = m.task_id AND a.user_id = m.user_id)) AS gone,
              b.key || '-' || t.number AS key, u.handle
         FROM merge_turns m
         JOIN tasks t ON t.id = m.task_id
         JOIN boards b ON b.id = t.board_id
         JOIN users u ON u.id = m.user_id
         LEFT JOIN runs r ON r.id = m.run_id
        WHERE m.repo = ?1`,
    )
    .bind(repo, new Date(now - RUN_LEASE_MS).toISOString(), new Date(now - INTERACTIVE_LEASE_MS).toISOString())
    .all<TurnRow>();
  return results.map((r) => ({
    taskId: r.task_id,
    userId: r.user_id,
    runId: r.run_id,
    queuedAt: r.queued_at,
    heldSince: r.held_since,
    turnSince: r.turn_since,
    runLive: r.live === 1,
    gone: r.gone === 1,
    key: r.key,
    handle: r.handle,
    boardId: r.board_id,
  }));
}

/** What a place says of a task on a board the caller isn't on: that it is there, nothing of whose. */
export const ELSEWHERE = "another board";

const place = (t: Turn, holding: boolean, seen: ReadonlySet<string>): MergePlace => ({
  key: seen.has(t.boardId) ? t.key : ELSEWHERE,
  handle: seen.has(t.boardId) ? t.handle : "",
  since: holding ? t.heldSince! : t.queuedAt,
  ...(!holding && t.turnSince ? { turnSince: t.turnSince } : {}),
});

const lockOf = (repo: string, line: MergeLine, seen: ReadonlySet<string>): MergeLock => ({
  repo,
  holder: line.holder ? place(line.holder as Turn, true, seen) : null,
  queue: line.queue.map((t) => place(t as Turn, false, seen)),
});

/**
 * The boards of a line's places the caller is on. A repo connected to two
 * boards has one lock; a place on a board the caller can't see says only
 * that it is there (ELSEWHERE), never which task or whose.
 */
async function seenBoards(db: D1Database, viewer: Viewer, line: MergeLine): Promise<Set<string>> {
  const boards = [...new Set([line.holder, ...line.queue].flatMap((t) => (t ? [(t as Turn).boardId] : [])))];
  if (!boards.length) return new Set();
  const { results } = await db
    .prepare(`SELECT board_id FROM board_members WHERE user_id = ?1 AND board_id IN (SELECT value FROM json_each(?2))`)
    .bind(viewer.user.id, JSON.stringify(boards))
    .all<{ board_id: string }>();
  return new Set(results.map((r) => r.board_id));
}

/**
 * A repo's line, tidied: the dropped places deleted, and the first in line
 * told its turn has come when the lock is free. Returns the line and the
 * tasks whose state changed, for the board changes.
 */
async function tidy(db: D1Database, repo: string): Promise<{ line: MergeLine; touched: Turn[] }> {
  const turns = await turnsOf(db, repo);
  const line = mergeLine(turns, Date.now());
  const touched = turns.filter((t) => line.dropped.includes(t.taskId));
  const statements = line.dropped.map((id) => db.prepare(`DELETE FROM merge_turns WHERE repo = ?1 AND task_id = ?2`).bind(repo, id));
  const due = turnDue(line);
  if (due) {
    const now = nowIso();
    statements.push(db.prepare(`UPDATE merge_turns SET turn_since = ?3 WHERE repo = ?1 AND task_id = ?2`).bind(repo, due.taskId, now));
    due.turnSince = now;
    touched.push(due as Turn);
  }
  if (statements.length) await db.batch(statements);
  return { line, touched };
}

/** Each touched task's board hears that the task changed, so its tab and its daemon look again. */
async function announce(db: D1Database, changes: Changes, touched: readonly Turn[]): Promise<void> {
  const byBoard = new Map<string, string[]>();
  for (const t of touched) byBoard.set(t.boardId, [...(byBoard.get(t.boardId) ?? []), t.taskId]);
  for (const [board, tasks] of byBoard) {
    const [bump] = await db.batch([bumpStatement(db, board)]);
    changes.board(await boardAudience(db, board), await taskChange(db, board, versionOf(bump), tasks));
  }
}

/** The repo a call names, or the board's only one; refused when it isn't one of the board's. */
async function repoOf(db: D1Database, boardId: string, body: Record<string, unknown>): Promise<string> {
  const { results } = await db.prepare(`SELECT repo FROM board_repos WHERE board_id = ?1 ORDER BY created_at`).bind(boardId).all<{ repo: string }>();
  const repos = results.map((r) => r.repo);
  if (body.repo === undefined || body.repo === null) {
    if (repos.length === 1) return repos[0];
    throw badRequest(repos.length ? `\`repo\` must name one of this board's repos: ${repos.join(", ")}` : "This board has no repo to merge into");
  }
  if (typeof body.repo !== "string") throw badRequest("`repo` must be a string, e.g. owner/name");
  const repo = repos.find((r) => r.toLowerCase() === (body.repo as string).trim().toLowerCase());
  if (!repo) throw badRequest(`\`repo\` must name one of this board's repos: ${repos.join(", ") || "it has none"}`);
  return repo;
}

/** The caller's run holding a live claim on the task; refused when there is none. */
async function claimingRun(db: D1Database, viewer: Viewer, taskId: string, key: string): Promise<string> {
  const claim = await db
    .prepare(
      `SELECT c.run_id FROM task_claims c JOIN runs r ON r.id = c.run_id
        WHERE c.task_id = ?1 AND r.user_id = ?2 AND ${LIVE_CLAIM}`,
    )
    .bind(taskId, viewer.user.id)
    .first<{ run_id: string }>();
  const own = viewer.access?.runId ?? null;
  if (!claim || (own !== null && claim.run_id !== own)) {
    throw conflict(`${key}: take the merge lock with the run that holds ${key}: claim it first (claim_task), a lane by its story`, "not_claimed");
  }
  return claim.run_id;
}

/** POST /api/tasks/:id/merge-lock. See the header. */
export async function postMergeLock(request: Request, env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const { task, board } = await taskFor(env, viewer, id, "editor");
  const body = await readJson(request);
  const repo = await repoOf(db, board.id, body);
  const runId = await claimingRun(db, viewer, task.id, task.key);

  const { line, touched } = await tidy(db, repo);
  const now = nowIso();
  const mine = line.holder?.taskId === task.id ? line.holder : line.queue.find((t) => t.taskId === task.id);
  let held = false;
  if (mayTake(line, task.id)) {
    /* Its turn, or nobody in the way: it holds the lock, through this run. The unique holder index
       refuses a second holder, should two runs race for a free lock. */
    const took = await db
      .prepare(
        `INSERT INTO merge_turns (repo, task_id, user_id, run_id, queued_at, held_since)
         SELECT ?1, ?2, ?3, ?4, ?5, ?5
          WHERE NOT EXISTS (SELECT 1 FROM merge_turns WHERE repo = ?1 AND held_since IS NOT NULL AND task_id <> ?2)
         ON CONFLICT (repo, task_id) DO UPDATE SET run_id = excluded.run_id, user_id = excluded.user_id,
           held_since = coalesce(merge_turns.held_since, excluded.held_since), turn_since = NULL`,
      )
      .bind(repo, task.id, viewer.user.id, runId, now)
      .run()
      .catch(() => null);
    held = (took?.meta.changes ?? 0) > 0;
  }
  if (!held && !mine) {
    await db
      .prepare(
        `INSERT INTO merge_turns (repo, task_id, user_id, queued_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (repo, task_id) DO NOTHING`,
      )
      .bind(repo, task.id, viewer.user.id, now)
      .run();
  }
  const after = await tidy(db, repo);
  const changed = [...touched, ...after.touched];
  if (held !== (line.holder?.taskId === task.id) || !mine) changed.push({ taskId: task.id, boardId: board.id } as Turn);
  await announce(db, changes, changed);
  const position = held ? 0 : after.line.queue.findIndex((t) => t.taskId === task.id) + 1;
  return json({ repo, held, position, lock: lockOf(repo, after.line, await seenBoards(db, viewer, after.line)) } satisfies MergeTake);
}

/** DELETE /api/tasks/:id/merge-lock: the task gives up its place, held or queued. */
export async function deleteMergeLock(request: Request, env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const { task, board } = await taskFor(env, viewer, id, "editor");
  const body = await readJson(request).catch(() => ({}));
  const repo = await repoOf(db, board.id, body);
  /* A run's secret lets go only of its own run's place (COPL-290): one its run holds, or the place of a
     task its run has claimed. The token or the app, a person's override, lets go of the task's place. */
  const own = viewer.access?.runId ?? null;
  const gone = await db
    .prepare(
      `DELETE FROM merge_turns WHERE repo = ?1 AND task_id = ?2
          AND (?3 IS NULL OR run_id = ?3
               OR EXISTS (SELECT 1 FROM task_claims c JOIN runs r ON r.id = c.run_id WHERE c.task_id = ?2 AND c.run_id = ?3 AND ${LIVE_CLAIM}))`,
    )
    .bind(repo, task.id, own)
    .run();
  const released = (gone.meta.changes ?? 0) > 0;
  if (!released && own && (await db.prepare(`SELECT 1 FROM merge_turns WHERE repo = ?1 AND task_id = ?2`).bind(repo, task.id).first())) {
    throw conflict(`${task.key}: its place for the merge lock is another run's; let it go with the run that holds ${task.key}`, "not_claimed");
  }
  const { line, touched } = await tidy(db, repo);
  await announce(db, changes, released ? [...touched, { taskId: task.id, boardId: board.id } as Turn] : touched);
  return json({ released, lock: lockOf(repo, line, await seenBoards(db, viewer, line)) });
}

/** GET /api/tasks/:id/merge-lock: the locks of the task's board's repos that anyone holds or waits for. */
export async function getMergeLock(env: Env, viewer: Viewer, id: string): Promise<Response> {
  const db = env.DB;
  const { board } = await taskFor(env, viewer, await taskIdOf(env, id), "viewer");
  const { results } = await db
    .prepare(`SELECT DISTINCT m.repo FROM merge_turns m JOIN board_repos br ON br.repo = m.repo WHERE br.board_id = ?1 ORDER BY m.repo`)
    .bind(board.id)
    .all<{ repo: string }>();
  const locks: MergeLock[] = [];
  for (const { repo } of results) {
    /* Read, not tidied: a GET writes nothing. The rules still say who counts. */
    const line = mergeLine(await turnsOf(db, repo), Date.now());
    locks.push(lockOf(repo, line, await seenBoards(db, viewer, line)));
  }
  return json({ locks });
}

/**
 * Every repo's line tidied, from the cron (COPL-293): a holder whose run died
 * or held too long, a turn come and gone, a place whose task closed, was
 * deleted or reassigned, all go, and the first in line hears its turn has
 * come, whether or not anyone writes the lock again. Its turn come, the task
 * is ready work again (merge_due), so whichever of its agent's boxes is on
 * starts it, a daemon restarted meanwhile included.
 */
export async function tidyMergeLocks(db: D1Database, changes: Changes): Promise<void> {
  const { results } = await db.prepare(`SELECT DISTINCT repo FROM merge_turns`).all<{ repo: string }>();
  for (const { repo } of results) {
    const { touched } = await tidy(db, repo);
    if (touched.length) await announce(db, changes, touched);
  }
}

/**
 * A run is over (its finish, or the sweep finding it dead): whatever it held
 * goes, and the next in line on each repo hears its turn has come.
 */
export async function releaseRunLocks(db: D1Database, changes: Changes, runId: string): Promise<void> {
  const { results } = await db
    .prepare(`SELECT m.repo, m.task_id, t.board_id FROM merge_turns m JOIN tasks t ON t.id = m.task_id WHERE m.run_id = ?1 AND m.held_since IS NOT NULL`)
    .bind(runId)
    .all<{ repo: string; task_id: string; board_id: string }>();
  if (!results.length) return;
  await db.batch(results.map((r) => db.prepare(`DELETE FROM merge_turns WHERE repo = ?1 AND task_id = ?2`).bind(r.repo, r.task_id)));
  const touched: Turn[] = results.map((r) => ({ taskId: r.task_id, boardId: r.board_id }) as Turn);
  for (const repo of new Set(results.map((r) => r.repo))) touched.push(...(await tidy(db, repo)).touched);
  await announce(db, changes, touched);
}
