/* ============================================================================
   The merge lock (COPL-230, domain/mergeLock.ts, migrations/0045_merge_turns.sql).
   ----------------------------------------------------------------------------
     POST   /api/tasks/:id/merge-lock  { repo? } → MergeTake
     DELETE /api/tasks/:id/merge-lock  { repo? } → { released: boolean, lock: MergeLock }
     GET    /api/tasks/:id/merge-lock            → { locks: MergeLock[] }
     GET    /api/tasks/:id/merge-check?repo&main → MergeCheck (COPL-297)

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

   Every write is conditional on the stored state at the write (COPL-296):
   a tidy deletes a place only while the rules still drop it, a turn comes
   only to a task still first with the lock free, a take holds only when no
   live place is ahead of its own, and a run's end lets go only of holds
   still that run's. A stale read changes nothing it shouldn't.

   Reading it needs only the viewer role: the locks of the task's board's
   repos that anyone holds or waits for. A repo on two boards has one lock,
   and a place on a board the caller isn't on reads as ELSEWHERE, with no
   task or handle.
   ========================================================================== */

import {
  MERGE_LOCK_MAX_MS,
  MERGE_TURN_MS,
  heldNext,
  mergeLine,
  queuedNext,
  turnDue,
  type MergeCheck,
  type MergeCheckItem,
  type MergeLine,
  type MergeLock,
  type MergePlace,
  type MergeTake,
  type MergeTurnRow,
} from "@/domain/mergeLock";
import { branchHead, repoDefaultBranch, repoToken } from "../githubApp";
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

/* ----------------------------------------------------------------------------
   The rules again, in SQL, for the writes (COPL-296). A line is read, then
   written, and other requests write in between: a run renews or takes the
   hold, a new run of the same task takes it over, another task joins or
   takes the lock. So every write here says, in its own WHERE, the state it
   is for, read at the write: a delete removes only a place that is still
   dropped by the rules, a turn comes only to a task still first with the
   lock free, and a take holds only when no live place is ahead of it. A
   write whose state has gone changes nothing, and the next tidy (the next
   call, or the cron) sees the line as it is.

   Every statement binds the cutoffs first (`cutoffs`), as ?1 to ?4, then the
   repo as ?5 and the task as ?6.
   ------------------------------------------------------------------------- */

/** ?1 held since before this: past the ceiling. ?2/?3 a supervised/interactive run seen before this: not live. ?4 a turn since before this: not taken in time. */
const cutoffs = (now: number) => [
  new Date(now - MERGE_LOCK_MAX_MS).toISOString(),
  new Date(now - RUN_LEASE_MS).toISOString(),
  new Date(now - INTERACTIVE_LEASE_MS).toISOString(),
  new Date(now - MERGE_TURN_MS).toISOString(),
];

/** Place `m`'s task no longer wants it: closed, deleted, or no longer assigned to whoever queued it. */
const GONE = (m: string) =>
  `(EXISTS (SELECT 1 FROM tasks gt WHERE gt.id = ${m}.task_id AND (gt.deleted_at IS NOT NULL OR gt.completed_at IS NOT NULL))
    OR NOT EXISTS (SELECT 1 FROM task_assignees ga WHERE ga.task_id = ${m}.task_id AND ga.user_id = ${m}.user_id))`;

/** Place `m` holds the lock, validly: within the ceiling, through a live run, its task still wanting it. */
const HOLDS = (m: string) =>
  `(${m}.held_since IS NOT NULL AND ${m}.held_since >= ?1
    AND EXISTS (SELECT 1 FROM runs hr WHERE hr.id = ${m}.run_id AND hr.status = 'running'
                  AND hr.last_seen_at > CASE hr.kind WHEN 'interactive' THEN ?3 ELSE ?2 END)
    AND NOT ${GONE(m)})`;

/** Place `m` waits, validly: not holding, its turn not come and gone, its task still wanting it. */
const WAITS = (m: string) => `(${m}.held_since IS NULL AND (${m}.turn_since IS NULL OR ${m}.turn_since >= ?4) AND NOT ${GONE(m)})`;

/** Place `w` is ahead of place `m` in line: queued earlier, or at the same moment with a lower task id. */
const AHEAD = (w: string, m: string) => `(${w}.queued_at < ${m}.queued_at OR (${w}.queued_at = ${m}.queued_at AND ${w}.task_id < ${m}.task_id))`;

/** Delete the place of ?6 on ?5 only while the rules still drop it: never a hold or a place taken since. */
const DROP = `DELETE FROM merge_turns
  WHERE repo = ?5 AND task_id = ?6 AND NOT ${HOLDS("merge_turns")} AND NOT ${WAITS("merge_turns")}`;

/** ?6's turn comes at ?7, only while it still waits untold, nobody holds, and no live place is ahead of it. */
const TURN = `UPDATE merge_turns SET turn_since = ?7
  WHERE repo = ?5 AND task_id = ?6 AND turn_since IS NULL AND ${WAITS("merge_turns")}
    AND NOT EXISTS (SELECT 1 FROM merge_turns w WHERE w.repo = ?5 AND w.task_id <> ?6
                      AND (${HOLDS("w")} OR (${WAITS("w")} AND ${AHEAD("w", "merge_turns")})))`;

/**
 * A repo's line, tidied: the dropped places deleted, and the first in line
 * told its turn has come when the lock is free. Returns the line as read and
 * the tasks whose state the writes changed, for the board changes.
 */
async function tidy(db: D1Database, repo: string): Promise<{ line: MergeLine; touched: Turn[] }> {
  const turns = await turnsOf(db, repo);
  const now = Date.now();
  const line = mergeLine(turns, now);
  const at = cutoffs(now);
  const candidates = turns.filter((t) => line.dropped.includes(t.taskId));
  const statements = candidates.map((t) => db.prepare(DROP).bind(...at, repo, t.taskId));
  const due = turnDue(line);
  if (due) {
    const since = new Date(now).toISOString();
    statements.push(db.prepare(TURN).bind(...at, repo, due.taskId, since));
    due.turnSince = since;
    candidates.push(due as Turn);
  }
  if (!statements.length) return { line, touched: [] };
  const done = await db.batch(statements);
  /* Only what a write changed is news: a place taken since its read stays, and says nothing. */
  return { line, touched: candidates.filter((_, i) => (done[i]?.meta.changes ?? 0) > 0) };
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

/** Whether the caller is a supervised run (something launched it) or a chat session. */
const runKind = (viewer: Viewer): "supervised" | "interactive" => (viewer.access?.runId ? "supervised" : "interactive");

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
  const at = cutoffs(Date.now());
  const now = nowIso();
  const mine = line.holder?.taskId === task.id ? line.holder : line.queue.find((t) => t.taskId === task.id);
  /* It holds the lock, through this run, when nobody holds it and no live place is ahead of its own
     (COPL-296: read at the write, not from the line above, so a task that joined or took the lock
     meanwhile is never jumped), or when it holds it already: a new run of the same task takes the
     hold over, as it took the claim, and the hold's ceiling still counts from when it was taken. A
     place of its own that the rules drop (a hold past the ceiling or of a dead run, a turn not
     taken) counts as joining now: a fresh hold when nobody live waits, else the back of the line
     below. The unique holder index still refuses a second holder. */
  const MINE = `coalesce((SELECT q.queued_at FROM merge_turns q WHERE q.repo = ?5 AND q.task_id = ?6 AND (${HOLDS("q")} OR ${WAITS("q")})), ?7)`;
  const took = await db
    .prepare(
      `INSERT INTO merge_turns (repo, task_id, user_id, run_id, queued_at, held_since)
       SELECT ?5, ?6, ?8, ?9, ?7, ?7
        WHERE NOT EXISTS (
          SELECT 1 FROM merge_turns w
           WHERE w.repo = ?5 AND w.task_id <> ?6
             AND (w.held_since IS NOT NULL OR (${WAITS("w")} AND (w.queued_at < ${MINE} OR (w.queued_at = ${MINE} AND w.task_id < ?6)))))
       ON CONFLICT (repo, task_id) DO UPDATE SET run_id = excluded.run_id, user_id = excluded.user_id,
         held_since = CASE WHEN ${HOLDS("merge_turns")} THEN merge_turns.held_since ELSE excluded.held_since END,
         queued_at = CASE WHEN ${HOLDS("merge_turns")} OR ${WAITS("merge_turns")} THEN merge_turns.queued_at ELSE excluded.queued_at END,
         turn_since = NULL`,
    )
    .bind(...at, repo, task.id, now, viewer.user.id, runId)
    .run()
    .catch(() => null);
  const held = (took?.meta.changes ?? 0) > 0;
  if (!held) {
    /* Queued: its place kept when it has a live one, or a new one at the back, which also replaces a
       place of its own the rules drop, so a stale place never stands in for a live one. */
    await db
      .prepare(
        `INSERT INTO merge_turns (repo, task_id, user_id, queued_at) VALUES (?5, ?6, ?8, ?7)
         ON CONFLICT (repo, task_id) DO UPDATE SET user_id = excluded.user_id, run_id = NULL, queued_at = excluded.queued_at,
           held_since = NULL, turn_since = NULL
          WHERE NOT ${HOLDS("merge_turns")} AND NOT ${WAITS("merge_turns")}`,
      )
      .bind(...at, repo, task.id, now, viewer.user.id)
      .run();
  }
  const after = await tidy(db, repo);
  const changed = [...touched, ...after.touched];
  if (held !== (line.holder?.taskId === task.id) || !mine) changed.push({ taskId: task.id, boardId: board.id } as Turn);
  await announce(db, changes, changed);
  const position = held ? 0 : after.line.queue.findIndex((t) => t.taskId === task.id) + 1;
  /* What to do now (COPL-307), so the procedure comes with the answer rather than from the guide. */
  const next = held ? heldNext(task.key) : `Queued at position ${position} for ${repo}'s merge lock. ${queuedNext(runKind(viewer), task.key)}`;
  return json({ repo, held, position, lock: lockOf(repo, after.line, await seenBoards(db, viewer, after.line)), next } satisfies MergeTake);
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

/** What a pre-merge check says it is, every time (COPL-297). */
export const MERGE_CHECK_ADVISORY =
  "Checked just now: the claim, the lock and review_first from Copland's own records, main from GitHub. This is a check, not a fence: the merge lock is cooperative, an expired hold revokes nothing, and anyone with push rights can still merge without asking. What it says holds only at the moment of the check, so merge right after it; if it fails, don't merge: take the lock again, or queue and hand off.";

/** The head of a GitHub repo's default branch, through the App; null when the App can't read it. */
async function githubMainHead(env: Env, repo: string): Promise<string | null> {
  const token = await repoToken(env, repo);
  if (!token) return null;
  return branchHead(token, repo, await repoDefaultBranch(token, repo));
}

/**
 * GET /api/tasks/:id/merge-check?repo&main (COPL-297): may the calling run
 * merge now? Checked at the call: its run holds a live claim on the task, it
 * holds the repo's lock for the task by the same rules the line keeps (within
 * the ceiling, through that run, so a run replaced or a hold expired never
 * passes), no person has to merge it (review_first on the task, or on an open
 * task of a story), and, given `main`, the default branch is still at that
 * commit (GitHub's, through the App; not checked on a plain remote, where git
 * refuses a push that isn't a fast-forward). A lane checks by its story, as it
 * took the lock. Reading needs the viewer role; only the holding run passes.
 */
export async function getMergeCheck(
  request: Request,
  env: Env,
  viewer: Viewer,
  id: string,
  mainHead: (env: Env, repo: string) => Promise<string | null> = githubMainHead,
): Promise<Response> {
  const db = env.DB;
  const { task, board } = await taskFor(env, viewer, await taskIdOf(env, id), "viewer");
  const url = new URL(request.url);
  const repo = await repoOf(db, board.id, { repo: url.searchParams.get("repo") ?? undefined });
  const main = (url.searchParams.get("main") ?? "").trim().toLowerCase();
  if (main && !/^[0-9a-f]{7,40}$/.test(main)) throw badRequest("`main` must be the default branch's commit you checked against (`git rev-parse origin/main`)");

  const claim = await db
    .prepare(`SELECT c.run_id, r.user_id FROM task_claims c JOIN runs r ON r.id = c.run_id WHERE c.task_id = ?1 AND ${LIVE_CLAIM}`)
    .bind(task.id)
    .first<{ run_id: string; user_id: string }>();
  /* The calling run: a supervised run's own, or the caller's run that holds the claim (a chat session's). */
  const run = viewer.access?.runId ?? (claim?.user_id === viewer.user.id ? claim.run_id : null);
  const checks: MergeCheckItem[] = [];
  checks.push(
    !run || !claim
      ? { name: "claim", ok: false, says: `no run of yours holds a live claim on ${task.key}: claim it again (claim_task), a lane by its story` }
      : claim.run_id !== run
        ? { name: "claim", ok: false, says: `another run holds ${task.key} now: this one was replaced, so it doesn't merge` }
        : { name: "claim", ok: true, says: `this run holds ${task.key}` },
  );

  const hold = await db
    .prepare(`SELECT m.run_id, m.held_since, ${HOLDS("m")} AS valid FROM merge_turns m WHERE m.repo = ?5 AND m.task_id = ?6`)
    .bind(...cutoffs(Date.now()), repo, task.id)
    .first<{ run_id: string | null; held_since: string | null; valid: number }>();
  const holds = !!run && hold?.held_since != null && hold.run_id === run && hold.valid === 1;
  checks.push(
    holds
      ? { name: "lock", ok: true, says: `this run holds ${repo}'s merge lock for ${task.key}` }
      : !hold
        ? { name: "lock", ok: false, says: `${task.key} has no place on ${repo}'s merge lock: take it (merge_lock), a lane by its story` }
        : hold.held_since === null
          ? { name: "lock", ok: false, says: `${task.key} is queued for ${repo}'s merge lock, not holding it. ${queuedNext(runKind(viewer), task.key)}` }
          : hold.run_id !== run
            ? { name: "lock", ok: false, says: `${repo}'s merge lock for ${task.key} is another run's: take it again with this one` }
            : { name: "lock", ok: false, says: `this run's hold on ${repo}'s merge lock has expired (held past 30 minutes, or its run's lease lapsed): take it again` },
  );

  const held =
    task.level === "story"
      ? (
          await db
            .prepare(
              `SELECT b.key || '-' || k.number AS key FROM tasks k JOIN boards b ON b.id = k.board_id
                WHERE k.parent_id = ?1 AND k.review_first = 1 AND k.completed_at IS NULL AND k.deleted_at IS NULL ORDER BY k.number`,
            )
            .bind(task.id)
            .all<{ key: string }>()
        ).results.map((r) => r.key)
      : [];
  checks.push(
    task.reviewFirst || held.length
      ? { name: "review_first", ok: false, says: `a person merges ${task.key} (review_first${held.length ? ` on ${held.join(", ")}` : ""}): open the PR, comment, and end your run` }
      : { name: "review_first", ok: true, says: "review_first is off: the run merges it" },
  );

  const passed = checks.every((c) => c.ok);
  const github = (await db.prepare(`SELECT kind FROM board_repos WHERE board_id = ?1 AND repo = ?2`).bind(board.id, repo).first<{ kind: string }>())?.kind === "github";
  let head: string | null = null;
  if (!main) checks.push({ name: "main", ok: null, says: "not checked: pass main, the default branch's commit you checked against" });
  else if (!github) checks.push({ name: "main", ok: null, says: "not checked on a plain git remote: a push to main that isn't a fast-forward is refused there" });
  else if (!passed) checks.push({ name: "main", ok: null, says: "not checked: an earlier check failed" });
  else {
    head = await mainHead(env, repo).catch(() => null);
    checks.push(
      head === null
        ? { name: "main", ok: null, says: `not checked: Copland couldn't read ${repo}'s default branch from GitHub` }
        : head.startsWith(main)
          ? { name: "main", ok: true, says: `the default branch is still at ${head.slice(0, 7)}` }
          : { name: "main", ok: false, says: `the default branch has moved on to ${head.slice(0, 7)} since ${main.slice(0, 7)}: bring it in, re-check, and check again` },
    );
  }
  const ok = checks.every((c) => c.ok !== false);
  /* What to do now (COPL-307): land, or what each failed check asks. */
  const next = ok
    ? `Land it now, right after this check, then release the lock (merge_lock { task: ${task.key}, action: release }).`
    : `Don't merge. ${checks.filter((c) => c.ok === false).map((c) => c.says).join(" ")}`;
  return json({
    ok,
    repo,
    task: task.key,
    checks,
    ...(holds && hold?.held_since ? { hold: { since: hold.held_since, until: new Date(Date.parse(hold.held_since) + MERGE_LOCK_MAX_MS).toISOString() } } : {}),
    advisory: MERGE_CHECK_ADVISORY,
    next,
  } satisfies MergeCheck);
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
  /* One statement, by the run (COPL-296): a hold a new run of the same task took over meanwhile is
     that run's, and stays. */
  const { results } = await db
    .prepare(
      `DELETE FROM merge_turns WHERE run_id = ?1 AND held_since IS NOT NULL
       RETURNING repo, task_id, (SELECT board_id FROM tasks t WHERE t.id = merge_turns.task_id) AS board_id`,
    )
    .bind(runId)
    .all<{ repo: string; task_id: string; board_id: string }>();
  if (!results.length) return;
  const touched: Turn[] = results.map((r) => ({ taskId: r.task_id, boardId: r.board_id }) as Turn);
  for (const repo of new Set(results.map((r) => r.repo))) touched.push(...(await tidy(db, repo)).touched);
  await announce(db, changes, touched);
}
