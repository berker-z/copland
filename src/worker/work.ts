/* ============================================================================
   The rules a claim hands back for the kind of work it is (COPL-305).
   ----------------------------------------------------------------------------
   POST /api/tasks/:id/claim (routes/runs.ts postClaim) returns, with the
   task, `work`: { role, integrate, rules } on a board with code, so a run
   (the daemon's prompt quotes it, COPL-306) or a chat session (claim_task
   returns it) knows how this work is done and finished without reading the
   whole guide. Nothing on a board without code, or for a milestone.

   The role is told apart the way the daemon tells it (`role_of` and
   `lane_of` in daemon/core/src/agent.rs): a story is a lane; an epic, or a
   task with children, is led (planned, not coded); a task of an open story
   assigned to the claimer is the lane's (`lane_task`); any other task is a
   worker's, done alone. integrate is how its board's first repo lands work,
   as the daemon works in the first: a PR on GitHub, a fast-forward of main
   on a plain git remote. checks/work.check.ts holds the table both sides are
   tested against (WORK_ROLES), and the daemon's test reads it from here.

   This is the only place these rules reach an agent (COPL-308): the guide
   keeps a small core and no longer has Code, Stories, Merging, Leading or
   Handoffs sections. What Copland enforces (leases, sweeps, strikes, who may
   set review_first) is said nowhere; docs/AGENT-RULES.md lists every rule
   and where it lives, for maintainers.
   ========================================================================== */

import { MERGE_LOCK_MAX_MS, queuedNext } from "@/domain/mergeLock";
import { HANDOFF_MARKER, type RunKind } from "@/domain/runs";
import type { Level } from "@/domain/types";

/** What a claimed task is, for the run doing it: the daemon's `COPLAND_ROLE`, plus a lane's task. */
export type WorkRole = "worker" | "lane" | "lane_task" | "lead";
/** How the board's code lands: a pull request (GitHub), or a fast-forward of main (a plain git remote). */
export type Integrate = "pr" | "fast_forward";

/** What a claim returns as `work` (COPL-305). */
export interface Work {
  role: WorkRole;
  integrate: Integrate;
  /** Markdown, addressed to the run: how to do and finish this work. */
  rules: string;
}

export interface RoleInput {
  level: Level;
  hasChildren: boolean;
  /** The board's first repo's kind, or null without code. */
  repo: "github" | "git" | null;
  /** The task's parent is an open story assigned to the claimer. */
  inMyStory: boolean;
}

/** The role, as the daemon's `role_of` and `lane_of` decide it; null for no code or a milestone. */
export function workRole(i: RoleInput): WorkRole | null {
  if (!i.repo) return null;
  if (i.level === "milestone") return null;
  if (i.level === "story") return "lane";
  if (i.level === "epic" || i.hasChildren) return "lead";
  return i.inMyStory ? "lane_task" : "worker";
}

/**
 * The cases the Worker and the daemon must agree on. The daemon's
 * `role_of_agrees_with_the_worker` test reads this table from this file, so
 * keep one case per line, in this shape.
 */
export const WORK_ROLES: Array<[Level, boolean, "github" | "git" | null, boolean, WorkRole | null]> = [
  ["task", false, "github", false, "worker"],
  ["task", false, "git", false, "worker"],
  ["task", false, "github", true, "lane_task"],
  ["task", true, "github", false, "lead"],
  ["task", true, "github", true, "lead"],
  ["story", false, "github", false, "lane"],
  ["story", true, "git", false, "lane"],
  ["epic", false, "github", false, "lead"],
  ["epic", true, "github", false, "lead"],
  ["milestone", false, "github", false, null],
  ["task", false, null, false, null],
  ["story", true, null, false, null],
];

export interface RulesInput {
  role: WorkRole;
  integrate: Integrate;
  /** The claimed task's key. */
  key: string;
  /** A lane's task: its story's key. */
  story: string | null;
  /** The repo, "owner/name" or the remote's name. */
  repo: string;
  /** review_first on the task, or for a story on any of its open tasks. */
  reviewFirst: boolean;
  /** supervised: something launched the run; interactive: a chat session. */
  run: RunKind;
}

const minutes = (ms: number) => ms / 60_000;

/** What to do when merge_lock says queued, by run kind: the take's own `next` (domain/mergeLock.ts). */
export function queuedRule(run: RunKind, on: string): string {
  return `If merge_lock says you are queued (held false, a position): ${queuedNext(run, on)}`;
}

/** The steps from a commit to work landed, under the merge lock taken by `lockBy`. */
function finishing(r: RulesInput, lockBy: string, land: string): string[] {
  return [
    `Commit. Then take the merge lock: merge_lock { task: ${lockBy} }, and hold it until your work has landed (${minutes(MERGE_LOCK_MAX_MS)} minutes at most). Do what needs no merge before you take it. ${queuedRule(r.run, lockBy)}`,
    "`git fetch`. If main moved since your base (`git log --oneline <base>..origin/main`), bring it in (`git merge origin/main`), read what changed (`git diff <base> origin/main`), above all where your work touches it, re-check your work against it, and say in a line on the task what moved and what you re-checked. Then run the full checks, whether main moved or not: this is their one run, on the work as it lands. Commits before it need none; a single check or test while you code is fine.",
    "Read the task again (get_task) and deal with what came in on its thread: a question or a change of course from the owner comes first. Never land work the thread has just questioned; if you can't tell what it wants, comment with an @mention and move the task to blocked.",
    land,
  ];
}

const numbered = (steps: string[]) => steps.map((s, i) => `${i + 1}. ${s}`).join("\n");

/** The check before the merge command, and what a failed one asks for. */
const CHECK =
  "merge_lock { action: check, main: <the origin/main commit you checked against> } must say ok right before you land: if it doesn't, don't. When the lock is the problem, take it again; when main moved, go back to the fetch; when review_first is set, stop for the person.";

function reviewRule(r: RulesInput, what: string): string {
  return r.reviewFirst
    ? `review_first is set${r.role === "lane" ? " on this story's work" : ""}: a person merges ${what}. Do the work, push, ${r.integrate === "pr" ? "open the PR, " : ""}comment on ${r.story ?? r.key} in a line, and end your run there, leaving the work in its active stage. Don't wait for the review or keep merging main into it.`
    : `review_first is off: ${what} is yours to land once CI is green, work people see included. Only a person sets it; if one does while you work, the pre-merge check says so, and then you stop for them.`;
}

const SCREENSHOTS =
  "When the work changes what people see (a page, a screen, anything drawn), comment on the task before you land or stop with screenshots of what changed at a desktop width and at 390px, attached with comment_on_task's images; if you can't take them, say so there, and why. For Copland's own repo, daemon/README.md's Screenshots section shows how.";

const TESTS =
  "Write tests that pin down the behaviour you add, so a later change that breaks it fails. If the task's summary shows overlap (other open tasks changing the same files), fetch main early and often and keep your edits there small.";

/** What to do when finished work won't land on main: hand the integration to a fresh run. */
function stuckRule(key: string, pr: boolean): string {
  return `If it won't land (a conflict you can't resolve with confidence, or checks you can't get green on the new main), don't force it. Push the branch as it is, create a sibling task \`Integrate ${key} onto main\` (create_task with ${key}'s parent) assigned to yourself, its brief naming the branch, the commits on main it collides with and what you tried, make ${key} depend on it, comment on ${key} with its key and move ${key} to blocked. That task starts from the pushed branch and lands both${pr ? ` (\`Fixes <its key>, fixes ${key}\`)` : ", moving both to done"}.`;
}

const TURN =
  "Your run ends when your turn does: wait for what you start (checks, CI) inside the call that runs it, and never leave something in the background to come back to. If it is too long to wait for, push what you have, comment where it stands, and move the task to todo.";

function handoffRule(story: string): string {
  return `Before you end, finished or not, write a handoff on ${story}: a comment whose first line is exactly \`${HANDOFF_MARKER}\`, then four parts in order. **What changed:** the tasks done, with their commits and PR, merged or open. **Where things are:** the branch and worktree, anything uncommitted or unpushed, the task in flight and how far it got. **Decisions made:** each with its reason. **What's left:** the next steps, in order. Write it for a reader who remembers nothing of your session. It reaches nobody's inbox, so anything a person must know or do goes in a short comment of its own. Hand off mid-lane only when you have to (queued for the merge lock, or your box turned off): at a clean point, pushed, then finish_run { status: completed, handoff: true }. Never for the size of your context or the time spent.`;
}

/** The rules text for a claim (COPL-305). */
export function workRules(r: RulesInput): string {
  const pr = r.integrate === "pr";
  const tail = (extra: string[]) => [...extra, ...(r.run === "supervised" ? [TURN] : [])].join("\n\n");

  if (r.role === "worker") {
    const land = pr
      ? `Push, open a PR (\`gh pr create --base main\`) with \`Fixes ${r.key}\` in its body, and wait for CI to go green. ${CHECK} Then merge at once (\`gh pr merge <n> --merge --delete-branch\`) and release the lock (merge_lock { task: ${r.key}, action: release }). The merge closes ${r.key}; don't move it yourself.`
      : `${CHECK} Then land it by fast-forwarding main (\`git push origin HEAD:main\`; git refuses once main has moved: go back to the fetch), release the lock (merge_lock { task: ${r.key}, action: release }), and move ${r.key} to done yourself.`;
    return tail([
      `**Rules for ${r.key}:** a lone code task on ${r.repo}, landed ${pr ? "through its own pull request" : "by fast-forwarding main (no pull requests)"}. Work on a branch named after it, the key lowercased first (\`${r.key.toLowerCase()}-short-title\`), from main as it was when you started: that commit is your base. ${TESTS}`,
      `Finish in this order:\n${numbered(finishing(r, r.key, land))}`,
      stuckRule(r.key, pr),
      reviewRule(r, pr ? "its PR" : "it"),
      SCREENSHOTS,
    ]);
  }

  if (r.role === "lane") {
    const order = `Take its open tasks (list_tasks { parent: ${r.key} }) in order: after the tasks each depends on, then as they stand on the board. With none, plan them first in one publish_plan { parent: ${r.key}, tasks }, in the order they are done, depends_on where one needs another's result (they get the story's assignee), then do them in this run.`;
    const each = pr
      ? `One branch for the whole story, named after it (\`${r.key.toLowerCase()}-short-title\`): make it from origin/main as it is now for the first task (\`git fetch\`, \`git switch -c <branch> origin/main\`) and stay on it. For each task: claim_task it, do it, commit (every message naming that task's key) and push before you claim the next, with no full checks per task: they run once, for the story, before its PR. A task opens no PR of its own, and stays active once pushed: it closes when the story's PR merges. ${TESTS}`
      : `Each task gets its own branch, named after it, from origin/main as it is when that task starts. For each task: claim_task it, do it, and land it on main by fast-forward as below, moving it to done, before you start the next. ${TESTS}`;
    const land = pr
      ? `Once the last task is pushed: open the story's one PR (\`gh pr create --base main\`) with a closing keyword for each of its tasks and for ${r.key} in its body (\`Fixes A-1, fixes A-2, fixes ${r.key}\`), and wait for CI to go green. ${CHECK} Then merge it once, with a merge commit (\`gh pr merge <n> --merge --delete-branch\`), and release the lock (merge_lock { task: ${r.key}, action: release }). That merge closes every task it names and the story.`
      : `${CHECK} Then fast-forward main (\`git push origin HEAD:main\`; refused once main moved: go back to the fetch), release the lock (merge_lock { task: ${r.key}, action: release }), and move the task to done.`;
    return tail([
      `**Rules for ${r.key}:** a story, which you run as a lane on ${r.repo}: its tasks one after another, in one worktree, ${pr ? "landing as one pull request" : "each landed on main by fast-forward (no pull requests)"}. Leave ${r.key} open: it closes when its tasks are done. ${order}`,
      each,
      `Finish ${pr ? "the story" : "each task"} in this order, the merge lock taken by the story:\n${numbered(finishing(r, r.key, land))}`,
      stuckRule(r.key, pr),
      reviewRule(r, pr ? "the story's PR" : "its tasks"),
      SCREENSHOTS,
      handoffRule(r.key),
    ]);
  }

  if (r.role === "lane_task") {
    const story = r.story ?? "its story";
    return tail([
      pr
        ? `**Rules for ${r.key}:** a task of story ${story}, whose lane does its tasks on one branch, landing as one pull request. Do it on the story's branch (named after ${story}, made from origin/main for its first task), commit with every message naming ${r.key}, and push before you claim the next task, with no full checks of its own: they run once, for the story. It opens no PR of its own, and stays active once pushed: it closes when the story's PR merges. The rules ${story}'s claim returned say how the story finishes. ${TESTS}`
        : `**Rules for ${r.key}:** a task of story ${story}, on ${r.repo} (no pull requests). Do it on its own branch from origin/main as it is now, land it by fast-forwarding main under the merge lock taken by ${story} (merge_lock { task: ${story} }, then the pre-merge check), and move it to done before you start the next. ${TESTS}`,
      reviewRule({ ...r, story }, pr ? "the story's PR" : "it"),
      SCREENSHOTS,
    ]);
  }

  /* No word of the turn: a lead plans and leaves its task open, so there is nothing to move back. */
  return [
    `**Rules for ${r.key}:** planned, not coded. Read ${r.repo} to see what the work touches, then publish the whole plan in one publish_plan { parent: ${r.key} }, never as a list in a brief: it makes every part ready at once, so no lane starts on half a plan. Leave ${r.key} open: it closes when its children are done.`,
    "An epic is planned as stories, which are lanes: tasks that touch the same files go in the same story, stories that share no files run side by side, and a story that needs another's result depends_on it. Under each story, its tasks (level task), each a commit or a few, in the order they are to be done, by depends_on where one starts from another's result. A task with children is planned the same way, into tasks (or stories, when they split into lanes).",
    "Give each story one assignee, yourself or whoever should do it: its tasks get the story's assignee, and assigned work starts by itself, a story as one run. Never set review_first on a child. Check overlap between stories (the overlap tool) and sequence, merge or leave them. What a child has to act on goes into its brief.",
  ].join("\n\n");
}

/**
 * The `work` a claim on `task` returns: one read of its board's first repo,
 * whether it has children, its parent story (open, assigned to `me`) and,
 * for a story, whether any open task of it is review_first. Null without
 * code or for a milestone.
 */
export async function workFor(
  db: D1Database,
  task: { id: string; key: string; boardId: string; level: Level; parentId: string | null; reviewFirst: boolean },
  boardKey: string,
  me: string,
  run: RunKind,
): Promise<Work | null> {
  const row = await db
    .prepare(
      `SELECT r.kind, r.repo,
              EXISTS (SELECT 1 FROM tasks k WHERE k.parent_id = ?1 AND k.deleted_at IS NULL) AS has_children,
              EXISTS (SELECT 1 FROM tasks k WHERE k.parent_id = ?1 AND k.deleted_at IS NULL AND k.completed_at IS NULL AND k.review_first = 1) AS held,
              (SELECT p.number FROM tasks p JOIN task_assignees a ON a.task_id = p.id AND a.user_id = ?4
                WHERE p.id = ?3 AND p.level = 'story' AND p.deleted_at IS NULL AND p.completed_at IS NULL) AS story
         FROM board_repos r WHERE r.board_id = ?2 ORDER BY r.repo LIMIT 1`,
    )
    .bind(task.id, task.boardId, task.parentId, me)
    .first<{ kind: "github" | "git"; repo: string; has_children: number; held: number; story: number | null }>();
  if (!row) return null;
  const role = workRole({ level: task.level, hasChildren: !!row.has_children, repo: row.kind, inMyStory: row.story !== null });
  if (!role) return null;
  const integrate: Integrate = row.kind === "github" ? "pr" : "fast_forward";
  const story = row.story !== null ? `${boardKey}-${row.story}` : null;
  const reviewFirst = task.reviewFirst || (role === "lane" && !!row.held);
  return { role, integrate, rules: workRules({ role, integrate, key: task.key, story, repo: row.repo, reviewFirst, run }) };
}
