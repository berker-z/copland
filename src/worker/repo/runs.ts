/* ============================================================================
   Runs and claims: the reads and the statements other modules batch
   (migrations/0015_runs_claims.sql, 0028_message_claims.sql, routes/runs.ts).
   ----------------------------------------------------------------------------
   A claim is live while claimed_until is in the future and its run is
   running; LIVE_CLAIM says so in SQL, and every read of a claim goes
   through it. Nothing deletes a lapsed claim on a timer: it is replaced by
   the next claim, or released with its run, its task, or its assignee.
   Message claims follow the same lease and end with their run too.
   ========================================================================== */

import { clientLabel } from "@/domain/clients";
import { INTERACTIVE_LEASE_MS, leaseFor, runStatus, runStuck, runUsage, shortAccount, shortRunId, type RunEnding, type RunKind } from "@/domain/runs";
import type { ApiAccess, Run, RunStep, RunUsage } from "@/domain/types";
import { randomToken, sha256Hex } from "../http";

const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

/** A claim `c` joined to its run `r` holds right now. Uses the database's clock, so it needs no binding. */
export const LIVE_CLAIM = `c.claimed_until > ${NOW_SQL} AND r.status = 'running'`;

const at = (ms: number) => new Date(Date.now() + ms).toISOString();

/** When a claim taken or renewed now by a run of this kind lapses. */
export const claimUntil = (kind: RunKind) => at(leaseFor(kind));

/**
 * What any call through a run keeps alive, at most once a minute so a busy
 * run does not write per call: the run's last_seen_at, and its claims (on
 * tasks and on messages) that have not lapsed yet. A claim that lapsed stays
 * lapsed; the run claims again if it still wants the task or the message.
 */
export function runTouchStatements(db: D1Database, runId: string, kind: RunKind): D1PreparedStatement[] {
  const now = new Date().toISOString();
  const renew = (table: "task_claims" | "message_claims") =>
    db
      .prepare(
        `UPDATE ${table} SET claimed_until = ?2
          WHERE run_id = ?1 AND claimed_until > ?3 AND claimed_until < ?4
            AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND status = 'running')`,
      )
      .bind(runId, claimUntil(kind), now, at(leaseFor(kind) - 60_000));
  return [
    db
      .prepare(`UPDATE runs SET last_seen_at = ?2 WHERE id = ?1 AND status = 'running' AND last_seen_at < ?3`)
      .bind(runId, now, at(-60_000)),
    renew("task_claims"),
    renew("message_claims"),
  ];
}

/**
 * The live interactive run of the token `t` in a query that selects from
 * api_tokens t, bound to ?3: the oldest moment it may last have been heard
 * from (interactiveSince). tokens.ts reads it on every token request.
 */
export const INTERACTIVE_RUN_OF_TOKEN = `(SELECT ir.id FROM runs ir
    WHERE ir.token_id = t.id AND ir.kind = 'interactive' AND ir.status = 'running' AND ir.last_seen_at > ?3)`;

/** The bound for INTERACTIVE_RUN_OF_TOKEN. */
export const interactiveSince = () => at(-INTERACTIVE_LEASE_MS);

/**
 * The interactive run of this credential, made if it has none: what a claim
 * without a run's secret runs under (COPL-69). One per credential, keyed by
 * the token (an OAuth connection is one token however often it refreshes),
 * because a chat client sends no session id, so two chat windows on the
 * same connection share it. A stale one is ended first, so the partial
 * unique index (migrations/0018) lets the new one in; two claims racing
 * here both insert-or-ignore and both read back the same run.
 */
export async function interactiveRun(db: D1Database, userId: string, access: ApiAccess): Promise<string> {
  if (access.interactiveRunId) return access.interactiveRunId;
  const now = new Date().toISOString();
  const lapsed = at(-INTERACTIVE_LEASE_MS);
  const STALE = `SELECT id FROM runs WHERE token_id = ?1 AND kind = 'interactive' AND status = 'running' AND last_seen_at <= ?2`;
  /* Its secret is never handed out; the hash only fills the column. */
  const hash = await sha256Hex(randomToken());
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare(`DELETE FROM task_claims WHERE run_id IN (${STALE})`).bind(access.tokenId, lapsed),
    db.prepare(`DELETE FROM message_claims WHERE run_id IN (${STALE})`).bind(access.tokenId, lapsed),
    db
      .prepare(`UPDATE runs SET status = 'cancelled', ended_at = ?3 WHERE id IN (${STALE})`)
      .bind(access.tokenId, lapsed, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO runs (id, user_id, token_id, token_hash, client, kind)
         SELECT ?1, ?2, ?3, ?4, t.client, 'interactive' FROM api_tokens t WHERE t.id = ?3`,
      )
      .bind(id, userId, access.tokenId, hash),
  ]);
  const row = await db
    .prepare(`SELECT id FROM runs WHERE token_id = ?1 AND kind = 'interactive' AND status = 'running'`)
    .bind(access.tokenId)
    .first<{ id: string }>();
  if (!row) throw new Error("Interactive run insert reported success but no row");
  return row.id;
}

/** The runs of this principal and, for a person, of their agents. */
const RUNS_OF = `(SELECT id FROM runs WHERE user_id = ?1 OR user_id IN (SELECT id FROM users WHERE owner_id = ?1))`;

/** The boards where this principal (or a person's agents) holds a live claim: who to tell when they go. */
export async function claimedBoards(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT t.board_id FROM task_claims c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = c.task_id
        WHERE c.run_id IN ${RUNS_OF} AND ${LIVE_CLAIM}`,
    )
    .bind(userId)
    .all<{ board_id: string }>();
  return results.map((r) => r.board_id);
}

/**
 * Ending everything a principal has running, when it can no longer act: an
 * agent paused or deleted, a person disabled (with their agents). Their
 * credentials stop resolving anyway; this makes the board say so at once
 * instead of when the claims lapse.
 */
export function endRunsStatements(db: D1Database, userId: string): D1PreparedStatement[] {
  return [
    db.prepare(`DELETE FROM task_claims WHERE run_id IN ${RUNS_OF}`).bind(userId),
    db.prepare(`DELETE FROM message_claims WHERE run_id IN ${RUNS_OF}`).bind(userId),
    db
      .prepare(`UPDATE runs SET status = 'cancelled', ended_at = ?2 WHERE status = 'running' AND id IN ${RUNS_OF}`)
      .bind(userId, new Date().toISOString()),
  ];
}

/** Ending one run, with why when it was said: its claims go with it. Guarded on running, so a second finish changes nothing (its reason included). */
export function finishRunStatements(
  db: D1Database,
  runId: string,
  status: RunEnding,
  reason: string | null,
  handedOff = false,
): D1PreparedStatement[] {
  return [
    db
      .prepare(`UPDATE runs SET status = ?2, ended_at = ?3, reason = ?4, handed_off = ?5 WHERE id = ?1 AND status = 'running'`)
      .bind(runId, status, new Date().toISOString(), reason, handedOff ? 1 : 0),
    db.prepare(`DELETE FROM task_claims WHERE run_id = ?1`).bind(runId),
    db.prepare(`DELETE FROM message_claims WHERE run_id = ?1`).bind(runId),
  ];
}

/**
 * A run's usage (COPL-71), taken once: guarded on none being there yet, not
 * on the run still running, since the runtime often finishes its own run
 * (finish_run) before its launcher sends the numbers with its own finish.
 */
export function recordUsageStatement(db: D1Database, runId: string, u: RunUsage): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE runs SET input_tokens = ?2, output_tokens = ?3, cache_read_tokens = ?4, cache_write_tokens = ?5,
                       cost_usd = ?6, turns = ?7, duration_ms = ?8, resumed = ?9, from_handoff = ?10
        WHERE id = ?1 AND input_tokens IS NULL`,
    )
    .bind(
      runId,
      u.inputTokens,
      u.outputTokens,
      u.cacheReadTokens,
      u.cacheWriteTokens,
      u.costUsd,
      u.turns,
      u.durationMs,
      u.resumed ? 1 : 0,
      u.fromHandoff ? 1 : 0,
    );
}

/**
 * A finish that lands after the cron's sweep ended the run as stale
 * (COPL-148, deadRuns.ts): its launcher's ending replaces the sweep's
 * "failed", once. Matches nothing for a run that is still running or that
 * was finished by its launcher, so it can go in the same batch as
 * finishRunStatements.
 */
export function correctSweptStatement(db: D1Database, runId: string, status: RunEnding, reason: string | null): D1PreparedStatement {
  return db
    .prepare(`UPDATE runs SET status = ?2, reason = ?3, swept_at = NULL WHERE id = ?1 AND swept_at IS NOT NULL AND status != 'running'`)
    .bind(runId, status, reason);
}

/**
 * A lane split between runs (COPL-289), touching the task bound at `?task`:
 * a live claim on an open story and a live claim on one of its open tasks,
 * held by different runs, with that task as the story or as the task. A
 * story's lane is one run (COPL-235), so the pair never stands. A write
 * that could make one (a claim, either way round; a new parent or level)
 * puts laneGuardStatement in its batch, so the check is at the write.
 */
export const LANE_SPLIT = (task: number) => `EXISTS (
  SELECT 1 FROM tasks k JOIN tasks p ON p.id = k.parent_id
    JOIN task_claims kc ON kc.task_id = k.id JOIN runs kr ON kr.id = kc.run_id
    JOIN task_claims pc ON pc.task_id = p.id JOIN runs pr ON pr.id = pc.run_id
   WHERE (k.id = ?${task} OR p.id = ?${task})
     AND p.level = 'story' AND p.deleted_at IS NULL AND p.completed_at IS NULL
     AND k.deleted_at IS NULL AND k.completed_at IS NULL
     AND kc.run_id != pc.run_id
     AND kc.claimed_until > ${NOW_SQL} AND kr.status = 'running'
     AND pc.claimed_until > ${NOW_SQL} AND pr.status = 'running')`;

/**
 * The guard for LANE_SPLIT: a row that breaks NOT NULL, inserted only when
 * the batch so far has split a lane, so it fails the batch and undoes all
 * of it, as the claim's own guard does (routes/runs.ts postClaim).
 */
export function laneGuardStatement(db: D1Database, taskId: string): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO task_claims (task_id, run_id, user_id, claimed_until) SELECT ?1, NULL, NULL, NULL WHERE ${LANE_SPLIT(1)}`)
    .bind(taskId);
}

/**
 * Claims on this board that no longer stand: their task closed or was
 * deleted, it went to a blocked stage (it waits on a person now, and
 * whoever picks it up after the answer claims it again), or their principal
 * is no longer among its assignees. The last statement of every task write,
 * so whatever the write did, it holds. It starts from the claims, which are
 * few (one per task a run is on right now), and looks up each one's task,
 * stage and assignment by key: starting from the board's tasks read every
 * task the board ever had, twice, on every write (COPL-261). CROSS JOIN
 * keeps that order: SQLite never reorders one, and left to itself the
 * planner walks the board's tasks by board_id first.
 */
export function releaseClaimsStatement(db: D1Database, boardId: string): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM task_claims
        WHERE task_id IN (
          SELECT c.task_id FROM task_claims c
            CROSS JOIN tasks t ON t.id = c.task_id
            LEFT JOIN stages s ON s.id = t.stage_id
           WHERE t.board_id = ?1
             AND (t.completed_at IS NOT NULL OR t.deleted_at IS NOT NULL OR s.category = 'blocked'
                  OR NOT EXISTS (SELECT 1 FROM task_assignees a WHERE a.task_id = c.task_id AND a.user_id = c.user_id)))`,
    )
    .bind(boardId);
}

/**
 * A principal's message claims whose message is no longer unread in their
 * inbox (marked read, or dismissed): it has been dealt with, so the claim
 * has done its job. The last statement of every inbox write.
 */
export function releaseReadMessagesStatement(db: D1Database, userId: string): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM message_claims
        WHERE user_id = ?1
          AND NOT EXISTS (SELECT 1 FROM inbox_items i
                           WHERE i.message_id = message_claims.message_id AND i.user_id = ?1 AND i.read_at IS NULL)`,
    )
    .bind(userId);
}

interface RunRow {
  id: string;
  user_id: string;
  client: string | null;
  kind: RunKind;
  status: "running" | RunEnding;
  started_at: string;
  last_seen_at: string;
  ended_at: string | null;
  reason: string | null;
  claims: string | null;
  host: string | null;
  account: string | null;
  task: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  turns: number | null;
  duration_ms: number | null;
  resumed: number | null;
  from_handoff: number | null;
  handed_off: number;
  handoff_asked_at: string | null;
  stop_at: string | null;
  step_tool: string | null;
  step_target: string | null;
  step_at: string | null;
  steps: string | null;
  live_usage: string | null;
  no_steps: number;
}

/** A run's kept steps (migrations/0051), oldest first; nothing for a run that sent none, or a column that won't parse. */
export function storedSteps(json: string | null): RunStep[] {
  if (!json) return [];
  try {
    const steps = JSON.parse(json) as unknown;
    return Array.isArray(steps) ? (steps as RunStep[]) : [];
  } catch {
    return [];
  }
}

/** A run's live usage as kept (migrations/0051), or null. */
export function storedUsage(json: string | null): RunUsage | null {
  if (!json) return null;
  try {
    return runUsage(JSON.parse(json)) ?? null;
  } catch {
    return null;
  }
}

/** The current step from its three columns. */
export const stepOf = (r: { step_tool: string | null; step_target: string | null; step_at: string | null }): RunStep | null =>
  r.step_tool && r.step_at ? { tool: r.step_tool, target: r.step_target, at: r.step_at } : null;

const RUN_SELECT = `
  SELECT r.id, r.user_id, r.client, r.kind, r.status, r.started_at, r.last_seen_at, r.ended_at, r.reason, r.host, r.account,
         r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.cost_usd, r.turns, r.duration_ms, r.resumed,
         r.from_handoff, r.handed_off, r.handoff_asked_at, r.stop_at, r.step_tool, r.step_target, r.step_at, r.steps, r.live_usage, r.no_steps,
         (SELECT b.key || '-' || t.number FROM tasks t JOIN boards b ON b.id = t.board_id WHERE t.id = r.task_id) AS task,
         (SELECT group_concat(b.key || '-' || t.number)
            FROM task_claims c JOIN tasks t ON t.id = c.task_id JOIN boards b ON b.id = t.board_id
           WHERE c.run_id = r.id AND c.claimed_until > ${NOW_SQL} AND r.status = 'running') AS claims
    FROM runs r`;

function toRun(row: RunRow): Run {
  return {
    id: row.id,
    short: shortRunId(row.id),
    client: row.client ? clientLabel(row.client) : null,
    kind: row.kind,
    status: runStatus(row.status, row.last_seen_at, row.kind),
    startedAt: row.started_at,
    lastSeenAt: row.last_seen_at,
    endedAt: row.ended_at,
    reason: row.reason,
    claims: row.claims ? row.claims.split(",") : [],
    host: row.host,
    account: row.account ? shortAccount(row.account) : null,
    task: row.task,
    usage:
      row.input_tokens === null
        ? null
        : {
            inputTokens: row.input_tokens,
            outputTokens: row.output_tokens ?? 0,
            cacheReadTokens: row.cache_read_tokens ?? 0,
            cacheWriteTokens: row.cache_write_tokens ?? 0,
            costUsd: row.cost_usd,
            turns: row.turns,
            durationMs: row.duration_ms,
            resumed: row.resumed === 1,
            fromHandoff: row.from_handoff === 1,
          },
    handedOff: row.handed_off === 1,
    handoffAskedAt: row.handoff_asked_at,
    stopAt: row.stop_at,
    stop: row.status === "running" && row.stop_at !== null && row.stop_at <= new Date().toISOString(),
    step: stepOf(row),
    steps: storedSteps(row.steps),
    stepsReported: row.no_steps !== 1,
    stuck: runStuck({ status: row.status, kind: row.kind, startedAt: row.started_at, stepAt: row.step_at, stepsReported: row.no_steps !== 1 }),
    liveUsage: storedUsage(row.live_usage),
  };
}

/** One run with its principal, or null. Who may see it is the caller's call. */
export async function findRun(db: D1Database, id: string): Promise<(Run & { userId: string }) | null> {
  const row = await db.prepare(`${RUN_SELECT} WHERE r.id = ?1`).bind(id).first<RunRow>();
  return row ? { ...toRun(row), userId: row.user_id } : null;
}

/** A principal's latest runs, newest first. */
export async function listRuns(db: D1Database, userId: string, limit = 5): Promise<Run[]> {
  const { results } = await db
    .prepare(`${RUN_SELECT} WHERE r.user_id = ?1 ORDER BY r.started_at DESC LIMIT ?2`)
    .bind(userId, limit)
    .all<RunRow>();
  return results.map(toRun);
}
