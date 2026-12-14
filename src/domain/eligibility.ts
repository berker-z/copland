/* ============================================================================
   Why an open task is waiting, decided once (COPL-291).
   ----------------------------------------------------------------------------
   An active stage covers many things: a run on it right now, a lane's task
   pushed on its story's branch, a parent following its children, a PR
   waiting for a person's review, a lane queued for its merge turn, and work
   whose run died and left it. Several places need to tell them apart: the
   daemon's ready list (worker/routes/work.ts getReady), the hourly recovery
   of stranded work (worker/deadRuns.ts sweepStranded) and the merge
   continuation that comes back once its turn has come (COPL-293). They all
   read one rule, this one: a task's disposition, the first of these that
   holds, in this order.

     closed              done, cancelled or deleted
     not_work            a milestone: a checkpoint
     parked              in backlog
     waiting_person      blocked: a person answers (also: retries spent)
     running             a live claim: a run or a chat session is on it
     waiting_merge       a place on a merge lock that still stands: held
                         by a live run, or queued with its turn not come
     merge_due           queued, and its turn has come: the continuation is
                         runnable, by its own run
     waiting_dependency  something it depends on is open
     lane                a task of an open story the principal holds: the
                         story's run does it, never a run of its own
     ready               in todo: a run may start it. A parent a person
                         put back in todo is ready whatever its children do
     rollup              active, following its children: a child blocked,
                         or (for anything but a story) a child under way; a
                         story only while a run is on one of its tasks,
                         since a story is a lane and its own work
     waiting_review      active, review_first (on it, or for a story on one
                         of its open tasks), and a PR open for a person; or
                         no GitHub on its board, so no PR to wait on
     waiting_person      as above with every PR closed unmerged: a person
                         turned it down, and moves it back to todo when it
                         should be done again (not the sweep on a timer)
     abandoned           active with none of the above: nobody is on it
                         and nothing it waits for; the sweep recovers it

   A merge place that no longer stands (a holder whose run died or held too
   long, a turn that came and went untaken) counts as none at all, so a stale
   row never keeps a task from recovery just by being there.

   The rules are pure here, for the table-driven check; worker/repo/
   eligibility.ts says the same in SQL for the queries, and the check holds
   the two to each other. Claim admission (routes/runs.ts postClaim) keeps
   its own checks on purpose: a person claiming a task by hand is how work
   waiting for review or for a person goes back to execution, which no
   scheduler would offer.
   ========================================================================== */

import type { Level, StageCategory } from "./types";

export const DISPOSITIONS = [
  "closed",
  "not_work",
  "parked",
  "waiting_person",
  "running",
  "waiting_merge",
  "merge_due",
  "lane",
  "waiting_dependency",
  "rollup",
  "ready",
  "waiting_review",
  "abandoned",
] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

/** What a scheduler may start a run on: ready work, and a merge continuation whose turn has come. */
export const RUNNABLE: readonly Disposition[] = ["ready", "merge_due"];

/** What the disposition is decided from: the durable state of one task, as one principal sees it. */
export interface EligibilityFacts {
  /** Completed or deleted. */
  closed: boolean;
  /** Its stage's category; null when it has no stage. */
  category: StageCategory | null;
  level: Level;
  /** A live claim, by any run. */
  liveClaim: boolean;
  /** Its place on a merge lock, if one still stands: held or queued, or queued with its turn come. */
  merge: "none" | "stands" | "due";
  /** Its parent is an open story assigned to the principal: a lane's task. */
  inLane: boolean;
  /** A task it depends on is open. */
  openDependency: boolean;
  /** Open children: one blocked, one in an active stage, one with a live claim. */
  childBlocked: boolean;
  childActive: boolean;
  childRunning: boolean;
  /** review_first on it, or for a story on one of its open tasks. */
  reviewHeld: boolean;
  /** Its PRs that aren't merged: an open or draft one, else a closed one, else none. */
  pulls: "none" | "open" | "closed";
  /** Its board has a GitHub repo, where review happens on a PR. */
  github: boolean;
}

/** The task's disposition: the first rule that holds, in the header's order. */
export function disposition(f: EligibilityFacts): Disposition {
  if (f.closed || f.category === null || f.category === "done" || f.category === "cancelled") return "closed";
  if (f.level === "milestone") return "not_work";
  if (f.category === "backlog") return "parked";
  if (f.category === "blocked") return "waiting_person";
  if (f.liveClaim) return "running";
  if (f.merge === "stands") return "waiting_merge";
  if (f.merge === "due") return "merge_due";
  if (f.openDependency) return "waiting_dependency";
  if (f.inLane) return "lane";
  if (f.category === "todo") return "ready";
  if (f.childBlocked || (f.childActive && (f.level !== "story" || f.childRunning))) return "rollup";
  if (!f.reviewHeld) return "abandoned";
  if (f.pulls === "open" || !f.github) return "waiting_review";
  if (f.pulls === "closed") return "waiting_person";
  return "abandoned";
}
