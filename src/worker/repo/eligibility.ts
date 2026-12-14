/* ============================================================================
   A task's disposition in SQL (COPL-291; the rules are domain/eligibility.ts).
   ----------------------------------------------------------------------------
   dispositionSql() is one CASE expression over a task `t` joined to its
   stage `s`, giving the same name domain/eligibility.ts disposition() gives
   for the same rows; checks/eligibility.check.ts holds the two to each
   other, case by case. A query filters on it (`= 'ready'`,
   `= 'abandoned'`) after its own joins have narrowed the tasks, so the
   subqueries run only for those, and SQLite's CASE stops at the first rule
   that holds: the stage's category and the task's own columns come first,
   the reads by index after.

   The clock is the database's, so the expression needs no binding but the
   principal, whose lane a story's task is: a SQL expression (`?1`, or a
   column) for the one the query is about.
   ========================================================================== */

import { MERGE_LOCK_MAX_MS, MERGE_TURN_MS } from "@/domain/mergeLock";
import { INTERACTIVE_LEASE_MS, RUN_LEASE_MS } from "@/domain/runs";
import { LIVE_CLAIM } from "./runs";

/** The database's now, moved back by `ms`, as an ISO string like the stored ones. */
const ago = (ms: number) => `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${Math.round(ms / 1000)} seconds')`;

/**
 * A merge place `m` that still stands (domain/mergeLock.ts mergeLine): held
 * by a run that is live and within the lock's ceiling, or waiting with its
 * turn not come. One whose turn has come and not gone is MERGE_DUE instead.
 */
export const MERGE_STANDS = `((m.held_since IS NOT NULL AND m.held_since > ${ago(MERGE_LOCK_MAX_MS)}
      AND EXISTS (SELECT 1 FROM runs mr WHERE mr.id = m.run_id AND mr.status = 'running'
                   AND mr.last_seen_at > CASE mr.kind WHEN 'interactive' THEN ${ago(INTERACTIVE_LEASE_MS)} ELSE ${ago(RUN_LEASE_MS)} END))
   OR (m.held_since IS NULL AND m.turn_since IS NULL))`;

/** A waiting merge place `m` whose turn has come, within the time it has to take the lock. */
export const MERGE_DUE = `(m.held_since IS NULL AND m.turn_since IS NOT NULL AND m.turn_since > ${ago(MERGE_TURN_MS)})`;

/** The disposition of task `t` in stage `s`, for the principal `who`. See the header. */
export function dispositionSql(who: string): string {
  return `CASE
    WHEN t.deleted_at IS NOT NULL OR t.completed_at IS NOT NULL OR s.category IS NULL OR s.category IN ('done', 'cancelled') THEN 'closed'
    WHEN t.level = 'milestone' THEN 'not_work'
    WHEN s.category = 'backlog' THEN 'parked'
    WHEN s.category = 'blocked' THEN 'waiting_person'
    WHEN EXISTS (SELECT 1 FROM task_claims c JOIN runs r ON r.id = c.run_id WHERE c.task_id = t.id AND ${LIVE_CLAIM}) THEN 'running'
    WHEN EXISTS (SELECT 1 FROM merge_turns m WHERE m.task_id = t.id AND ${MERGE_STANDS}) THEN 'waiting_merge'
    WHEN EXISTS (SELECT 1 FROM merge_turns m WHERE m.task_id = t.id AND ${MERGE_DUE}) THEN 'merge_due'
    WHEN EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks u ON u.id = d.depends_on_id
                  WHERE d.task_id = t.id AND u.deleted_at IS NULL AND u.completed_at IS NULL) THEN 'waiting_dependency'
    WHEN t.parent_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM tasks p JOIN task_assignees pa ON pa.task_id = p.id AND pa.user_id = ${who}
       WHERE p.id = t.parent_id AND p.level = 'story' AND p.deleted_at IS NULL AND p.completed_at IS NULL AND p.board_id = s.board_id) THEN 'lane'
    WHEN s.category = 'todo' THEN 'ready'
    WHEN EXISTS (SELECT 1 FROM tasks k JOIN stages ks ON ks.id = k.stage_id
                  WHERE k.parent_id = t.id AND k.deleted_at IS NULL AND k.completed_at IS NULL
                    AND (ks.category = 'blocked'
                         OR (ks.category = 'active' AND (coalesce(t.level, 'task') != 'story'
                             OR EXISTS (SELECT 1 FROM task_claims c JOIN runs r ON r.id = c.run_id WHERE c.task_id = k.id AND ${LIVE_CLAIM}))))) THEN 'rollup'
    WHEN NOT (t.review_first = 1
              OR (t.level = 'story' AND EXISTS (SELECT 1 FROM tasks k WHERE k.parent_id = t.id AND k.review_first = 1
                                                 AND k.deleted_at IS NULL AND k.completed_at IS NULL))) THEN 'abandoned'
    WHEN EXISTS (SELECT 1 FROM task_code tc WHERE tc.task_id = t.id AND tc.kind = 'pull' AND tc.state IN ('open', 'draft')) THEN 'waiting_review'
    WHEN NOT EXISTS (SELECT 1 FROM board_repos br WHERE br.board_id = t.board_id AND br.kind = 'github') THEN 'waiting_review'
    WHEN EXISTS (SELECT 1 FROM task_code tc WHERE tc.task_id = t.id AND tc.kind = 'pull' AND tc.state = 'closed') THEN 'waiting_person'
    ELSE 'abandoned'
  END`;
}
