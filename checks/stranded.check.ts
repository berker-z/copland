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

   Deliberate waits stay through repeated sweeps (COPL-292): review_first
   work with its PR open, a story held for review by one of its tasks,
   review_first work whose PR a person closed, review_first work on a board
   without GitHub, and a lane queued for its merge turn. A lane whose run
   died recovers as its story, its pushed tasks left for it; a merge place
   that no longer stands keeps nothing. A task claimed or closed between the
   sweep finding it and moving it stays as it is then: the move is guarded.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { Changes } = await import("../src/worker/live.ts");
const { STRANDED_MS, sweepStranded } = await import("../src/worker/deadRuns.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

/* Now, not a fixed day: the rule for why work waits reads live claims and merge places on the database's clock. */
const NOW = new Date();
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
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/code', 'sam', '2026-01-01');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b2', 'Plain', 'PL', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b2', 'sam', 'owner'), ('b2', 'dev', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('b2-todo', 'b2', 'todo', 1, 'todo'), ('b2-doing', 'b2', 'doing', 2, 'active'), ('b2-done', 'b2', 'done', 4, 'done');
`);

let n = 0;
/** A task on b1, in `stage`, last changed at `updated`, assigned to `who`. */
function task(id: string, stage: string, updated: string, who: string[], opts: { parent?: string; level?: string; review?: boolean; board?: string } = {}) {
  const board = opts.board ?? "b1";
  db.prepare(
    `INSERT INTO tasks (id, board_id, number, title, stage_id, parent_id, level, review_first, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sam', ?)`,
  ).run(id, board, ++n, id, board === "b1" ? stage : `${board}-${stage}`, opts.parent ?? null, opts.level ?? "task", opts.review ? 1 : 0, updated);
  for (const u of who) db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)`).run(id, u);
}
let runs = 0;
function claim(taskId: string, until: string) {
  const run = `run-${taskId}-${++runs}`;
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

/* COPL-292: deliberate waits stay put, sweep after sweep. */
function pull(taskId: string, state: string) {
  db.prepare(`INSERT INTO task_code (id, task_id, repo_id, kind, name, url, state, ref, updated_at) VALUES (?, ?, 'r1', 'pull', ?, 'u', ?, 'closes', ?)`).run(
    `pr-${taskId}-${state}`,
    taskId,
    `#${taskId}`,
    state,
    quiet,
  );
}
/* A review_first leaf, its PR open for a person. */
task("review", "doing", quiet, ["dev"], { review: true });
pull("review", "open");
/* A story held for review by one of its tasks: the story's one PR is open, its tasks pushed. */
task("held", "doing", quiet, ["dev"], { level: "story" });
task("held1", "doing", quiet, ["dev"], { parent: "held", review: true });
task("held2", "doing", quiet, ["dev"], { parent: "held" });
pull("held", "open");
/* review_first, its PR closed unmerged: a person turned it down, and a person sends it back. */
task("declined", "doing", quiet, ["dev"], { review: true });
pull("declined", "closed");
/* review_first whose run died before it opened a PR: abandoned like any other. */
task("unopened", "doing", quiet, ["dev"], { review: true });
/* review_first on a board without GitHub: no PR to wait on, so it waits for review as it is. */
task("plain", "doing", quiet, ["dev"], { review: true, board: "b2" });
/* A lane whose run died with its tasks pushed: the story recovers, its tasks wait for it. */
task("lane", "doing", quiet, ["dev"], { level: "story" });
task("lane1", "doing", quiet, ["dev"], { parent: "lane" });
task("lane2", "todo", quiet, ["dev"], { parent: "lane" });
/* Merge places: one that stands keeps its task; a stale one (holder dead, turn come and gone) doesn't. */
function place(taskId: string, how: "queued" | "dead-holder" | "turn-gone") {
  let run: string | null = null;
  if (how === "dead-holder") {
    run = `run-${taskId}-${++runs}`;
    db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client, status) VALUES (?, 'dev', 'tk', ?, 'claude-code', 'failed')`).run(run, `rh-${run}`);
  }
  db.prepare(`INSERT INTO merge_turns (repo, task_id, user_id, run_id, queued_at, held_since, turn_since) VALUES (?, ?, 'dev', ?, ?, ?, ?)`).run(
    `sam/${taskId}`,
    taskId,
    run,
    quiet,
    how === "dead-holder" ? ago(5 * 60_000) : null,
    how === "turn-gone" ? ago(20 * 60_000) : null,
  );
}
task("queued", "doing", quiet, ["dev"], { level: "story" });
place("queued", "queued");
task("deadlock", "doing", quiet, ["dev"]);
place("deadlock", "dead-holder");
task("missed", "doing", quiet, ["dev"]);
place("missed", "turn-gone");

const stage = (id: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(id) as { stage_id: string }).stage_id;
const env = { DB: d1(db) } as unknown as Parameters<typeof sweepStranded>[0];
const changes = new Changes();
const moved = await sweepStranded(env, changes, NOW);

t("a story planned and left in doing goes back to todo", stage("story") === "todo");
t("so does a leaf task left the same way", stage("leaf") === "todo");
const keyOf = (id: string) => `BB-${(db.prepare(`SELECT number FROM tasks WHERE id = ?`).get(id) as { number: number }).number}`;
t(
  "the sweep says which it moved",
  moved.sort().join() === ["story", "leaf", "unopened", "lane", "deadlock", "missed"].map(keyOf).sort().join(),
);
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

t("a review_first task with its PR open stays", stage("review") === "doing");
t("a story held for review by a task stays, and so do its tasks", stage("held") === "doing" && stage("held1") === "doing" && stage("held2") === "doing");
t("a review_first task whose PR was closed unmerged stays for a person", stage("declined") === "doing");
t("a review_first task whose run died before its PR goes back", stage("unopened") === "todo");
t("a review_first task on a board without GitHub stays", stage("plain") === "b2-doing");
t("a lane whose run died goes back as its story", stage("lane") === "todo");
t("its pushed task stays where it is, for the lane, and never runs alone", stage("lane1") === "doing" && stage("lane2") === "todo");
t("a lane queued for its merge turn stays", stage("queued") === "doing");
t("a merge place held by a dead run doesn't keep its task", stage("deadlock") === "todo");
t("nor does a turn that came and went", stage("missed") === "todo");
{
  /* Repeated sweeps, past the quiet period again: the waits still wait. */
  const later = new Date(NOW.getTime() + 3 * STRANDED_MS);
  for (let i = 0; i < 3; i++) await sweepStranded(env, new Changes(), later);
  t("three more sweeps later the waits are still where they were", ["review", "held", "declined", "queued"].every((id) => stage(id) === "doing"));
}

/* Guarded (COPL-292): a task claimed, or closed, between the sweep finding it and moving it stays as it is now. */
for (const [name, meddle, want] of [
  ["a task claimed after the sweep found it isn't moved", (id: string) => claim(id, ago(-5 * 60_000)), "doing"],
  ["a task closed after the sweep found it isn't reopened", (id: string) => db.prepare(`UPDATE tasks SET stage_id = 'done', completed_at = ?, updated_at = ? WHERE id = ?`).run(ago(0), ago(0), id), "done"],
] as Array<[string, (id: string) => void, string]>) {
  const id = `race${n}`;
  task(id, "doing", quiet, ["dev"]);
  const real = d1(db);
  /* The sweep's candidate read, then someone else's write before its move. */
  const racing = {
    ...real,
    prepare: (sql: string) => {
      const stmt = real.prepare(sql);
      if (!sql.includes("AS agent_id")) return stmt;
      return {
        bind: (...args: unknown[]) => {
          const bound = stmt.bind(...args);
          return { ...bound, all: async <T>() => { const out = await bound.all<T>(); meddle(id); return out; } };
        },
      };
    },
  } as unknown as D1Database;
  const went = await sweepStranded({ DB: racing } as unknown as Parameters<typeof sweepStranded>[0], new Changes(), NOW);
  t(name, stage(id) === want && went.length === 0);
  t(`${name}, and gets no comment`, !db.prepare(`SELECT 1 FROM comments WHERE task_id = ?`).get(id));
}

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) {
    failed++;
    console.error(`FAIL ${name}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} stranded work checks passed`);
if (failed) process.exit(1);
