/* ============================================================================
   Rows-read budgets for checks/reads.check.ts (COPL-149).
   ----------------------------------------------------------------------------
   Rows D1 reads to answer each route once, summed over its statements, on
   the larger of the check's two seeds. `flat` routes must also read the
   same on both seeds within the check's margin: what they read must not
   grow with a board's history. A change that makes a route read less lowers
   its budget here in the same commit, and says so in its PR; one that makes
   it read more says why. Set at main's numbers when the check came in; the
   routes not yet flat read their board's whole history, which the rest of
   COPL-131 takes away. The board read went flat with COPL-150 (open tasks
   and the last two weeks' closed ones); its paged older history is a page
   of 100. Besides the routes, the live rows are a tab's cost: what a tab
   reads when it hears a task edit (COPL-151), a changed-files report
   (COPL-207), a burst of edits, or its socket coming back (COPL-209), which
   since COPL-210 asks what changed instead of reading the board whole, and
   the box's when it hears a task edit (COPL-211). Two more costs nobody
   asks for (COPL-261): the claims sweep every task write ends with, and a
   cron tick's housekeeping.
   ========================================================================== */

export interface Budget {
  /** Most rows the route may read on the larger seed. */
  rows: number;
  /** Must read the same on both seeds: nothing in it grows with history. */
  flat: boolean;
}

export const BUDGETS: Record<string, Budget> = {
  "GET /api/boards": { rows: 39, flat: true },
  /* What runs cost (COPL-71): every task's own runs, one grouped read. Each
     parent's progress and its subtree's cost are one row of task_rollup
     (COPL-208), not a walk of its subtree and its runs: 806 before. */
  "GET /api/boards/:id": { rows: 737, flat: true },
  "GET /api/boards/:id/shell": { rows: 29, flat: true },
  /* 3116 before task_rollup (COPL-208). */
  "GET /api/boards/:id/closed": { rows: 3112, flat: true },
  "GET /api/tasks/:id": { rows: 26, flat: true },
  /* The open tasks waiting on one (COPL-212), for the daemon's chains: it
     read GET /api/boards/:id for them before. */
  "GET /api/tasks/:id/dependents": { rows: 35, flat: true },
  /* A task modal's merge locks (COPL-230), refetched with its board: the
     task, its board, and the repos with a place on a lock, none in the seed. */
  "GET /api/tasks/:id/merge-lock": { rows: 28, flat: true },
  /* The run holding a task and its steps (COPL-278), refetched by the task
     modal of the run's owner when its steps arrive, a few seconds apart at
     most: the task as GET /api/tasks/:id reads it, its live claim, and the
     run, whose steps are on its own row. */
  "GET /api/tasks/:id/run": { rows: 33, flat: true },
  "GET /api/inbox": { rows: 241, flat: true },
  /* Where each agent runs (COPL-183, for the box): its reported hosts, one
     read over the owner's agents; 139 before. The boards' stages read once
     and a task's own row only under one of the owner's agents (COPL-211):
     141 before, and on the real data the tasks read went from 593 rows to
     343, the seed having little backlog and few tasks of other people's. */
  "GET /api/wired": { rows: 139, flat: true },
  /* A story's tasks wait for its lane (COPL-235): the ready task's parent
     is read to see whether it is a story the caller is on; 43 before.
     Ready is one rule shared with the sweep (COPL-291, repo/eligibility.ts),
     a CASE that asks in one fixed order for every caller (claim, merge
     place, dependencies, lane): two rows more on the seed than the order
     tuned for this route alone, and no more as history grows; 44 before.
     It offers merge continuations too (COPL-293), so the caller's tasks in
     an active stage are asked as well: the seed's one, claimed, costs its
     claim's two rows; 46 before. */
  "GET /api/tasks/ready": { rows: 48, flat: true },
  "GET /api/tasks/mine": { rows: 5731, flat: false },
  "GET /api/messages/recipients": { rows: 15, flat: true },
  /* Settings › access (COPL-159): yours, and the apps connected as your
     agents; 4 rows before it listed the agents' apps. */
  "GET /api/tokens": { rows: 9, flat: true },
  /* What a listening tab reads after one task edit (COPL-151): until then,
     GET /api/boards/:id and GET /api/boards, 778 rows on the larger seed
     (12213 before COPL-150). */
  "live: one task edit, heard": { rows: 24, flat: true },
  /* Ten edits inside one window (COPL-209), between a task and its parent
     epic: each read once, the epic with its progress (kept in task_rollup
     since COPL-208; 105 before). Acting every 300 ms as before, a round
     for each edit or two read them again each round. */
  "live: a burst of edits, heard": { rows: 33, flat: true },
  /* What changed on a board since a tab's version (COPL-210), here one
     task edit it missed: the board's change log after that version and the
     task, as the board read has it. Until then, a tab that fell behind read
     GET /api/boards/:id. */
  "GET /api/boards/:id/changes": { rows: 26, flat: true },
  /* What a tab on a board reads when its socket comes back (COPL-209),
     having missed an edit: what changed since its version (COPL-210) and the
     boards list, at most once a window however often the network drops.
     776 when it read the board whole (845 before COPL-208's rollup); before
     COPL-209, every query the tab held, on every reconnect. */
  "live: a reconnect": { rows: 65, flat: true },
  /* What a tab reads to open a task from the inbox or /wired without holding
     its board (COPL-153): its shell, the task and its parent. Until then,
     GET /api/boards/:id, 739 rows. 107 before its parent's progress summed
     what its subtree's runs cost (COPL-71), 136 after, and 64 since its
     parent's progress is one row of task_rollup (COPL-208). */
  "inbox: one task opened": { rows: 64, flat: true },
  /* What a tab holding the board reads when a run reports changed files
     (COPL-207): the board's overlap. Until then, GET /api/boards/:id, 806 rows. */
  "live: a changed-files report, heard": { rows: 13, flat: true },
  /* What a box reads when it hears one of its agents' tasks edited
     (COPL-211): GET /api/wired?tasks= for the tasks the event names, which
     it sorts onto its last whole read. Until then, GET /api/wired, 141 rows. */
  "box: one task edit, heard": { rows: 17, flat: true },
  /* The claims sweep at the end of every task write (COPL-261): it starts
     from the claims, one a running task. 1240 rows (2440 on the doubled
     seed) when it started from every task on the board, twice. */
  "write: stale claims released": { rows: 5, flat: true },
  /* A cron tick with nothing to delete (COPL-261): sessions and OAuth codes
     only. 520 (1000 doubled) when every tick also ran the keep-window
     deletes, which read every task_files row against its task. */
  "cron: housekeeping, a 5-minute tick": { rows: 4, flat: true },
  /* The first tick of each hour adds runs, tokens and task_files. Not flat:
     the files pass reads the files closed tasks keep for FILES_KEEP_MS. */
  "cron: housekeeping, the hourly tick": { rows: 1000, flat: false },
  /* The hourly purge finding nothing due (COPL-113): deleted tasks by the
     tasks_deleted index, and the boards table. */
  "cron: purge, nothing due": { rows: 6, flat: true },
  /* The hourly sweep for agent work stranded in doing (COPL-260), finding
     none: the active stages, then each board's tasks in them by index. */
  "cron: stranded work, none": { rows: 31, flat: true },
};
