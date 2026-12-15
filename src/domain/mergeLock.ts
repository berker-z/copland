/* ============================================================================
   One merge at a time per repo (COPL-230; board doc orchestration, section 4).
   ----------------------------------------------------------------------------
   A run takes its repo's merge lock before it brings in main and merges, and
   lets go when its merges are in. A run that can't have it is queued, first
   come first served, by the task it named (a lane's story, or a lone task),
   so the queue outlives the session that joined it: a queued lane hands off,
   its daemon lets the job go, and when its turn comes Copland offers it as
   ready work again (merge_due, domain/eligibility.ts, COPL-293), to whichever
   of the agent's boxes is on.

   Pure rules here; the table is migrations/0045_merge_turns.sql and the
   routes are worker/routes/mergeLock.ts.
   ========================================================================== */

/** How long a run may hold the lock: past this, the next in line may have it. */
export const MERGE_LOCK_MAX_MS = 30 * 60 * 1000;

/** How long the first in line has to take the lock once it is free: past this, it loses its place. */
export const MERGE_TURN_MS = 15 * 60 * 1000;

/**
 * What a run queued for the lock by task `key` does now (COPL-307): the
 * take's and the check's `next`, and the rules a claim returns (worker/work.ts).
 * A supervised run hands off, and its daemon starts the next session when the
 * turn comes; a chat session tells its person and takes it again later.
 */
export function queuedNext(run: "supervised" | "interactive", key: string): string {
  return run === "supervised"
    ? `You keep your place, even when your run ends: don't wait in the session. Write a handoff on ${key} saying you are queued for the merge, and call finish_run { status: completed, handoff: true }; the daemon starts your next session when your turn comes, and that session takes the lock.`
    : `You keep your place: tell the person you're queued for the merge, and take it again later (merge_lock { task: ${key} }). When your turn comes, take it within ${MERGE_TURN_MS / 60_000} minutes or you lose your place.`;
}

/** What a run that holds the lock by task `key` does now (COPL-307). */
export function heldNext(key: string): string {
  return `It is yours until you release it, your run ends, or ${MERGE_LOCK_MAX_MS / 60_000} minutes pass. Now: \`git fetch\`, bring main in and re-check your work against it, read the task's thread again, get CI green, then run the pre-merge check (merge_lock { task: ${key}, action: check, main: <the origin/main commit you checked against> }) and land right after it passes. Release the lock at once after (merge_lock { task: ${key}, action: release }).`;
}

/** One task's place on a repo's lock, as stored, with whether its run is live. */
export interface MergeTurnRow {
  taskId: string;
  userId: string;
  /** The run holding it; null while queued. */
  runId: string | null;
  queuedAt: string;
  heldSince: string | null;
  /** When the lock was free with it first in line, so its turn had come. */
  turnSince: string | null;
  /** Its run is running and heard from within its lease. Only matters while it holds. */
  runLive: boolean;
  /**
   * Its task no longer wants the place (COPL-293): closed, cancelled or
   * deleted, or no longer assigned to whoever queued it. Such a place is
   * dropped, held or waiting, so it never blocks itself or anyone else.
   */
  gone?: boolean;
}

/** A repo's lock after the dead and the late are dropped: who holds it, and who waits, in order. */
export interface MergeLine {
  holder: MergeTurnRow | null;
  queue: MergeTurnRow[];
  /** The tasks whose place is gone: a holder whose run died or held too long, or a turn not taken in time. */
  dropped: string[];
}

/**
 * Who holds a repo's lock and who waits, at `now`. A holder goes when its run
 * isn't live (the lock expires with the run's lease) or it has held past
 * MERGE_LOCK_MAX_MS; a waiting task goes when its turn came more than
 * MERGE_TURN_MS ago and it never took the lock. Either goes when its task
 * is gone (closed, deleted, reassigned).
 */
export function mergeLine(rows: readonly MergeTurnRow[], now: number): MergeLine {
  const dropped: string[] = [];
  let holder: MergeTurnRow | null = null;
  const queue: MergeTurnRow[] = [];
  for (const row of rows) {
    if (row.gone) {
      dropped.push(row.taskId);
    } else if (row.heldSince !== null) {
      if (!row.runLive || now - Date.parse(row.heldSince) > MERGE_LOCK_MAX_MS) dropped.push(row.taskId);
      else holder = row;
    } else if (row.turnSince !== null && now - Date.parse(row.turnSince) > MERGE_TURN_MS) {
      dropped.push(row.taskId);
    } else {
      queue.push(row);
    }
  }
  queue.sort((a, b) => a.queuedAt.localeCompare(b.queuedAt) || a.taskId.localeCompare(b.taskId));
  return { holder, queue, dropped };
}

/** The task whose turn has just come and hasn't been told yet: first in line with the lock free. */
export function turnDue(line: MergeLine): MergeTurnRow | null {
  if (line.holder || line.queue.length === 0) return null;
  return line.queue[0].turnSince === null ? line.queue[0] : null;
}

/** One place on a repo's lock, as the API says it. */
export interface MergePlace {
  /** The task's key, e.g. COPL-12. */
  key: string;
  /** Who took it or joined the queue: an agent's handle, e.g. sam/dev. */
  handle: string;
  /** When it took the lock, for the holder; when it joined the queue, for the rest. */
  since: string;
  /** For a waiting task: its turn has come (the lock is free and it is first), since then. */
  turnSince?: string;
}

/** A repo's merge lock: who holds it and who waits, in order. */
export interface MergeLock {
  repo: string;
  holder: MergePlace | null;
  queue: MergePlace[];
}

/** One check of a pre-merge check: true passed, false failed, null not checked (and why, in `says`). */
export interface MergeCheckItem {
  /** claim: the calling run holds a live claim on the task. lock: it holds the repo's lock for it, validly. review_first: no person has to merge it. main: the default branch is still at the commit the run checked against. */
  name: "claim" | "lock" | "review_first" | "main";
  ok: boolean | null;
  says: string;
}

/**
 * What the pre-merge check answered (GET /api/tasks/:id/merge-check, COPL-297):
 * whether the calling run may merge now, by Copland's records read at the
 * call and, for main, GitHub's. ok is true only when claim, lock and
 * review_first passed and main didn't fail. It is a check, not a fence: the
 * lock is cooperative, and nothing stops a merge made without asking.
 */
export interface MergeCheck {
  ok: boolean;
  repo: string;
  task: string;
  checks: MergeCheckItem[];
  /** The hold that passed: when it was taken, and when the ceiling ends it. */
  hold?: { since: string; until: string };
  /** What the check is and isn't: the same words every time. */
  advisory: string;
  /** What to do now (COPL-307): merge and release when ok, else what each failed check asks. */
  next: string;
}

/** What taking the lock answered (POST /api/tasks/:id/merge-lock). */
export interface MergeTake {
  repo: string;
  /** The caller holds it now. */
  held: boolean;
  /** Its place in the queue, 1 for next; 0 while it holds. */
  position: number;
  lock: MergeLock;
  /** What to do now (COPL-307): finish under the lock when held; when queued, for a supervised run hand off, for a chat session tell the person and take it again later. */
  next: string;
}
