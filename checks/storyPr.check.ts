/* ============================================================================
   A story lands as one PR (COPL-271): routes/github.ts onPush and onPull.
   ----------------------------------------------------------------------------
   Run: npm run check. The webhook's handlers run for real (checks/worker.ts)
   on the migrations in an in-memory node:sqlite. A push to the story's branch
   links the cards its new commits name, and the branch's later pushes and
   its deletion move every task on it; commits only brought over from main
   name nothing. One merged PR with `Fixes` for each card and the story shows
   on every one of them and closes them all.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { onPush, onPull } = await import("../src/worker/routes/github.ts");
const { Changes } = await import("../src/worker/live.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('story', 'b1', 1, 'the story', 'doing', 0, 'story', NULL, 'sam'),
    ('a', 'b1', 2, 'first card', 'doing', 1, 'task', 'story', 'sam'),
    ('b', 'b1', 3, 'second card', 'doing', 2, 'task', 'story', 'sam'),
    ('other', 'b1', 4, 'on main', 'todo', 3, 'task', NULL, 'sam');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/x', 'sam', '2026-12-14T00:00:00Z');
`);
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof onPush>[0];
const hook = { id: "r1", board_id: "b1", board_key: "BB", repo: "sam/x", connected_by: "sam" };
const NOW = "2026-12-14T10:00:00Z";
const BRANCH = "bb-1-the-story";

const rows = (kind: string) =>
  (db.prepare(`SELECT task_id, state, head_sha FROM task_code WHERE kind = ? ORDER BY task_id`).all(kind) as {
    task_id: string;
    state: string;
    head_sha: string | null;
  }[]);
const on = (kind: string) => rows(kind).map((r) => r.task_id).join(",");
const stage = (task: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(task) as { stage_id: string }).stage_id;

await onPush(env, hook, {
  ref: `refs/heads/${BRANCH}`,
  after: "s1",
  commits: [
    { message: "the first card's server side (BB-2)", distinct: true },
    { message: "bring main in: BB-4's fix", distinct: false },
  ],
}, NOW);
t("the story's branch is on the story, by its name, and on the card its commit names", on("branch") === "a,story");
t("a commit main brought in names nothing", !on("branch").includes("other"));

await onPush(env, hook, { ref: `refs/heads/${BRANCH}`, after: "s2", commits: [{ message: "BB-3: the second card", distinct: true }] }, NOW);
t("the next card's commit adds it", on("branch") === "a,b,story");
t("every task on the branch moves with its head", rows("branch").every((r) => r.head_sha === "s2" && r.state === "open"));

await onPull(
  env,
  hook,
  {
    action: "opened",
    repository: { default_branch: "main" },
    pull_request: {
      number: 9,
      title: "the story",
      body: "Fixes BB-2, fixes BB-3, fixes BB-1",
      html_url: "https://github.com/sam/x/pull/9",
      state: "open",
      head: { ref: BRANCH, sha: "s2" },
      base: { ref: "main" },
    },
  },
  NOW,
  new Changes(),
);
t("the story's one PR shows on every card and on the story", on("pull") === "a,b,story");

await onPull(
  env,
  hook,
  {
    action: "closed",
    repository: { default_branch: "main" },
    pull_request: {
      number: 9,
      title: "the story",
      body: "Fixes BB-2, fixes BB-3, fixes BB-1",
      html_url: "https://github.com/sam/x/pull/9",
      state: "closed",
      merged: true,
      head: { ref: BRANCH, sha: "s2" },
      base: { ref: "main" },
    },
  },
  NOW,
  new Changes(),
);
t("one merge closes every card", stage("a") === "done" && stage("b") === "done");
t("and the story", stage("story") === "done");
t("and nothing it doesn't name", stage("other") === "todo");
t("each shows the PR merged", rows("pull").every((r) => r.state === "merged"));

/* The merge lands on main: its commits name the story's tasks, and main is no branch of theirs. */
await onPush(env, hook, {
  ref: "refs/heads/main",
  after: "m1",
  repository: { default_branch: "main" },
  commits: [
    { message: "Merge pull request #9 from sam/bb-1-the-story", distinct: true },
    { message: "BB-2, BB-4 and BB-3", distinct: true },
  ],
}, NOW);
t("a push to the default branch links no task its commits name", !rows("branch").some((r) => r.head_sha === "m1"));

await onPush(env, hook, { ref: `refs/heads/${BRANCH}`, deleted: true, after: "0000000" }, NOW);
t("the branch deleted closes it on every task, the cards its commits named too", rows("branch").every((r) => r.state === "closed"));

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} story PR checks passed`);
if (failed) process.exit(1);
