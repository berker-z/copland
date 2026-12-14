/* ============================================================================
   Agent work stranded in doing goes back to todo (src/worker/deadRuns.ts
   sweepStranded, COPL-260).
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in node:sqlite. The case that started it: a story planned
   into tasks, all in todo, left in doing with nobody on it, as COPL-228
   was for seven weeks. It goes back to todo as its agent's change, with a
   comment saying why, and its epic stays where it is. So does a leaf task
   in the same state. Left alone: work touched within the hour, a task with
   a claim (live, or lapsed within the hour), a task a person is assigned
   to, unassigned work, and a parent that is active because a child is.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { Changes } = await import("../src/worker/live.ts");
const { STRANDED_MS, sweepStranded } = await import("../src/worker/deadRuns.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const NOW = new Date("2026-12-14T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const quiet = ago(STRANDED_MS + 60_000);
const recent = ago(10 * 60_000);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('backlog', 'b1', 'backlog', 0, 'backlog'), ('todo', 'b1', 'todo', 1, 'todo'), ('doing', 'b1', 'doing', 2, 'active'),
    ('blocked', 'b1', 'blocked', 3, 'blocked'), ('done', 'b1', 'done', 4, 'done');
`);

let n = 0;
/** A task on b1, in `stage`, last changed at `updated`, assigned to `who`. */
function task(id: string, stage: string, updated: string, who: string[], opts: { parent?: string; level?: string } = {}) {
  db.prepare(
    `INSERT INTO tasks (id, board_id, number, title, stage_id, parent_id, level, created_by, updated_at) VALUES (?, 'b1', ?, ?, ?, ?, ?, 'sam', ?)`,
  ).run(id, ++n, id, stage, opts.parent ?? null, opts.level ?? "task", updated);
  for (const u of who) db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)`).run(id, u);
}
function claim(taskId: string, until: string) {
  const run = `run-${taskId}`;
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(run, `rh-${run}`);
  db.prepare(`INSERT INTO task_claims (task_id, run_id, user_id, claimed_until) VALUES (?, ?, 'dev', ?)`).run(taskId, run, until);
}

/* COPL-226 > COPL-228: an epic, a story planned into tasks and left in doing. */
task("epic", "doing", quiet, [], { level: "epic" });
task("story", "doing", quiet, ["dev"], { parent: "epic", level: "story" });
task("s1", "todo", quiet, ["dev"], { parent: "story" });
task("s2", "todo", quiet, ["dev"], { parent: "story" });
/* A leaf in the same state. */
task("leaf", "doing", quiet, ["dev"]);
/* Left alone. */
task("touched", "doing", recent, ["dev"]);
task("claimed", "doing", quiet, ["dev"]);
claim("claimed", ago(-5 * 60_000));
task("lapsed", "doing", quiet, ["dev"]);
claim("lapsed", ago(30 * 60_000));
task("shared", "doing", quiet, ["dev", "sam"]);
task("mine", "doing", quiet, ["sam"]);
task("nobody", "doing", quiet, []);
task("lead", "doing", quiet, ["dev"], { level: "story" });
task("busy", "doing", quiet, ["dev"], { parent: "lead" });
claim("busy", ago(-5 * 60_000));
task("waiting", "blocked", quiet, ["dev"]);

const stage = (id: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(id) as { stage_id: string }).stage_id;
const env = { DB: d1(db) } as unknown as Parameters<typeof sweepStranded>[0];
const changes = new Changes();
const moved = await sweepStranded(env, changes, NOW);

t("a story planned and left in doing goes back to todo", stage("story") === "todo");
t("so does a leaf task left the same way", stage("leaf") === "todo");
t("the sweep says which it moved", moved.sort().join() === "BB-2,BB-5");
t("its epic stays active: it has a child in todo", stage("epic") === "doing");
t("the story's tasks are left as they were", stage("s1") === "todo" && stage("s2") === "todo");
{
  const said = db.prepare(`SELECT author_id, text FROM comments WHERE task_id = 'story'`).get() as { author_id: string; text: string } | undefined;
  t("with a comment by its agent saying why", said?.author_id === "dev" && said.text.startsWith("Back to todo:") && said.text.includes("doing"));
  const logged = db
    .prepare(`SELECT actor_id, via FROM events WHERE task_id = 'story' AND kind = 'task.updated' ORDER BY rowid DESC LIMIT 1`)
    .get() as { actor_id: string; via: string } | undefined;
  t("and the move in its history, as the agent's, signed", logged?.actor_id === "dev" && logged.via === "Copland: nobody on it");
}

t("work touched within the hour stays", stage("touched") === "doing");
t("a task with a live claim stays", stage("claimed") === "doing");
t("a task whose claim lapsed within the hour stays", stage("lapsed") === "doing");
t("a task a person is assigned to stays, even with an agent beside them", stage("shared") === "doing" && stage("mine") === "doing");
t("unassigned work stays", stage("nobody") === "doing");
t("a parent active because a child is under way stays", stage("lead") === "doing");
t("blocked work is not doing, and stays", stage("waiting") === "blocked");
t("a second sweep moves nothing", (await sweepStranded(env, new Changes(), NOW)).length === 0);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) {
    failed++;
    console.error(`FAIL ${name}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} stranded work checks passed`);
if (failed) process.exit(1);
