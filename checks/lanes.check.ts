/* ============================================================================
   A story is a lane (COPL-235): one run holds the story and does its tasks.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes and the sweep run for real
   (checks/worker.ts) on the migrations in an in-memory node:sqlite.
   GET /api/tasks/ready (routes/work.ts) offers a story the caller is on
   instead of its tasks, and a story's task to a caller who isn't on the
   story; POST /api/tasks/:id/claim (routes/runs.ts) refuses a story's task
   as `lane` while another run holds the story, and lets the run that holds
   it take its tasks in turn; and when that run dies, deadRuns.ts puts back
   the task it was on and the story, leaves closed tasks closed, and counts
   strikes on each, so a story whose lane dies three times goes to blocked.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, ReadyTask, Viewer } from "../src/domain/types.ts";

const { getReady } = await import("../src/worker/routes/work.ts");
const { postClaim } = await import("../src/worker/routes/runs.ts");
const { patchTask } = await import("../src/worker/routes/tasks.ts");
const { sweepStaleRuns } = await import("../src/worker/deadRuns.ts");
const { Changes } = await import("../src/worker/live.ts");
const { asAccess } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('blocked', 'b1', 'blocked', 2, 'blocked'), ('done', 'b1', 'done', 3, 'done');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('story', 'b1', 1, 'the lane', 'todo', 0, 'story', NULL, 'sam'),
    ('a', 'b1', 2, 'first', 'todo', 1, 'task', 'story', 'sam'),
    ('b', 'b1', 3, 'second', 'todo', 2, 'task', 'story', 'sam'),
    ('c', 'b1', 4, 'third', 'todo', 3, 'task', 'story', 'sam'),
    ('epic', 'b1', 5, 'an epic', 'todo', 4, 'epic', NULL, 'sam'),
    ('e1', 'b1', 6, 'under the epic', 'todo', 5, 'task', 'epic', 'sam'),
    ('other', 'b1', 7, 'sam''s story', 'todo', 6, 'story', NULL, 'sam'),
    ('x', 'b1', 8, 'dev''s task in it', 'todo', 7, 'task', 'other', 'sam'),
    ('loose', 'b1', 9, 'no parent', 'todo', 8, 'task', NULL, 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES
    ('story', 'dev'), ('a', 'dev'), ('b', 'dev'), ('c', 'dev'), ('e1', 'dev'), ('other', 'sam'), ('x', 'dev'), ('loose', 'dev');
`);
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postClaim>[0];
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const sam: Viewer["user"] = { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const as = (runId: string): Viewer => ({
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam, grants: [], workFrom: "members", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", runId } satisfies ApiAccess,
});

const stage = (task: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(task) as { stage_id: string }).stage_id;
const ready = async (runId: string) => {
  const body = (await (await getReady(env, as(runId))).json()) as { tasks: ReadyTask[] };
  return body.tasks.map((r) => r.id).sort();
};
/** The status and code a claim is refused with, or "ok". */
const claim = async (runId: string, task: string) => {
  try {
    const viewer = as(runId);
    await asAccess(viewer.access!, () => postClaim(env, viewer, task, new Changes()));
    return "ok";
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string };
    return `${e.status} ${e.code}`;
  }
};
const startRun = (id: string) =>
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(id, `rh-${id}`);
/** The run goes quiet past its lease, and the cron sweeps it. */
const dies = async (id: string) => {
  const long = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(`UPDATE runs SET last_seen_at = ? WHERE id = ?`).run(long, id);
  db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE run_id = ?`).run(long, id);
  await sweepStaleRuns(env, ctx);
};

/* Ready: the story is offered, not its tasks; the rest as ever. */
startRun("r1");
startRun("r2");
const offered = await ready("r1");
t("a story the caller is on is offered", offered.includes("story"));
t("its tasks are not offered on their own", !offered.includes("a") && !offered.includes("b") && !offered.includes("c"));
t("a task under a story the caller isn't on is offered, since its daemon won't run that lane", offered.includes("x"));
t("a task under an epic is offered", offered.includes("e1"));
t("a task with no parent is offered", offered.includes("loose"));

/* Claims: the lane's run takes the story, then its tasks one at a time. */
t("a run claims the story", (await claim("r1", "story")) === "ok" && stage("story") === "doing");
const refusal = await (async () => {
  try {
    const viewer = as("r2");
    await asAccess(viewer.access!, () => postClaim(env, viewer, "a", new Changes()));
    return null;
  } catch (error) {
    return error as { status: number; code: string; message: string };
  }
})();
t("another run is refused a story's task with lane", refusal?.status === 409 && refusal.code === "lane");
t("the refusal names the story and the run", !!refusal?.message.includes("BB-1") && !!refusal.message.includes("r1"));
t("the run that holds the story claims its first task", (await claim("r1", "a")) === "ok" && stage("a") === "doing");
t("and its second, holding several claims at once", (await claim("r1", "b")) === "ok");
const held = (db.prepare(`SELECT task_id FROM task_claims WHERE run_id = 'r1' ORDER BY task_id`).all() as Array<{ task_id: string }>).map((r) => r.task_id);
t("one run holds the story and both tasks", held.join(",") === "a,b,story");
t("claiming again a task it holds only renews it", (await claim("r1", "a")) === "ok");
t("a task under a story nobody holds is claimed as ever", (await claim("r2", "x")) === "ok");

/* The lane run closes a, is on b, never got to c, and dies. */
const viewer = as("r1");
await asAccess(viewer.access!, () =>
  patchTask(new Request("https://x.test/", { method: "PATCH", body: JSON.stringify({ stageId: "done" }) }), env, viewer, "a", new Changes()),
);
t("its first task is done, and the story stays under way", stage("a") === "done" && stage("story") === "doing");
await dies("r1");
t("after the lane run dies, the task it closed stays closed", stage("a") === "done");
t("the task it was on goes back to todo", stage("b") === "todo");
t("the story goes back to todo, and parents following doesn't undo it", stage("story") === "todo");
t("the task it never claimed stays in todo", stage("c") === "todo");
t("once the lane is gone, its story's tasks can be claimed", (await claim("r2", "c")) === "ok");

/* Two more lane runs die: three in a row on the story, and it waits for a person. */
db.prepare(`UPDATE tasks SET stage_id = 'todo' WHERE id = 'c'`).run();
db.exec(`DELETE FROM task_claims WHERE task_id = 'c'`);
for (const id of ["r3", "r4"]) {
  startRun(id);
  await claim(id, "story");
  await claim(id, "b");
  await dies(id);
}
t("a story whose lane dies three times in a row goes to blocked", stage("story") === "blocked");
t("and so does the task all three were on", stage("b") === "blocked");

/* One branch per story (COPL-271): the lane takes its next card once the card below has commits on the story's branch. */
db.exec(`
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('repo', 'b1', 'sam/b', 'sam', '2026-12-14T00:00:00Z');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('st', 'b1', 10, 'a lane', 'todo', 9, 'story', NULL, 'sam'),
    ('p', 'b1', 11, 'first card', 'todo', 10, 'task', 'st', 'sam'),
    ('q', 'b1', 12, 'on p', 'todo', 11, 'task', 'st', 'sam'),
    ('r', 'b1', 13, 'on q', 'todo', 12, 'task', 'st', 'sam'),
    ('z', 'b1', 14, 'on p and loose', 'todo', 13, 'task', 'st', 'sam'),
    ('st2', 'b1', 15, 'nobody holds it', 'todo', 14, 'story', NULL, 'sam'),
    ('m', 'b1', 16, 'pushed', 'todo', 15, 'task', 'st2', 'sam'),
    ('n', 'b1', 17, 'on m', 'todo', 16, 'task', 'st2', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES
    ('st', 'dev'), ('p', 'dev'), ('q', 'dev'), ('r', 'dev'), ('z', 'dev'), ('st2', 'dev'), ('m', 'dev'), ('n', 'dev');
  INSERT INTO task_dependencies (task_id, depends_on_id) VALUES ('q', 'p'), ('r', 'q'), ('z', 'p'), ('z', 'loose'), ('n', 'm');
`);
const push = (task: string, kind: "branch" | "pull", name: string, state = "open") =>
  db
    .prepare(
      `INSERT INTO task_code (id, task_id, repo_id, kind, name, url, state, ref, updated_at) VALUES (?, ?, 'repo', ?, ?, 'https://x.test', ?, 'mentions', '2026-12-14T00:00:00Z')`,
    )
    .run(`${task}-${kind}-${name}`, task, kind, name, state);
startRun("r5");
t("the lane claims its story and first card", (await claim("r5", "st")) === "ok" && (await claim("r5", "p")) === "ok");
t("the next card waits while the one below has nothing pushed", (await claim("r5", "q")) === "409 waiting");
push("p", "pull", "41");
push("p", "branch", "bb-11-first-card");
t("a PR or a branch of the card's own no longer counts", (await claim("r5", "q")) === "409 waiting");
push("p", "branch", "bb-10-a-lane");
t("with the card below's commits on the story's branch, the lane claims the next", (await claim("r5", "q")) === "ok");
t("a card whose sibling below has nothing on the story's branch still waits", (await claim("r5", "r")) === "409 waiting");
push("q", "branch", "bb-10-a-lane", "closed");
t("a deleted story branch doesn't count", (await claim("r5", "r")) === "409 waiting");
db.exec(`UPDATE task_code SET state = 'open' WHERE task_id = 'q'`);
t("once it is there, the next card is the lane's", (await claim("r5", "r")) === "ok");
t("a dependency outside the story still makes it wait", (await claim("r5", "z")) === "409 waiting");
push("m", "branch", "bb-15-nobody-holds-it");
startRun("r6");
t("a run that doesn't hold the story waits as ever", (await claim("r6", "n")) === "409 waiting");
t("so does an interactive session", (await claim(undefined as unknown as string, "n")) === "409 waiting");

/* A lane is one run, whichever comes first, checked at the write (COPL-289). */
db.exec(`
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('s3', 'b1', 20, 'child first', 'todo', 20, 'story', NULL, 'sam'),
    ('k1', 'b1', 21, 'claimed alone', 'todo', 21, 'task', 's3', 'sam'),
    ('k2', 'b1', 22, 'its sibling', 'todo', 22, 'task', 's3', 'sam'),
    ('s4', 'b1', 23, 'raced story first', 'todo', 23, 'story', NULL, 'sam'),
    ('k4', 'b1', 24, 'its task', 'todo', 24, 'task', 's4', 'sam'),
    ('s5', 'b1', 25, 'raced child first', 'todo', 25, 'story', NULL, 'sam'),
    ('k5', 'b1', 26, 'its task', 'todo', 26, 'task', 's5', 'sam'),
    ('s6', 'b1', 27, 'replanned', 'todo', 27, 'story', NULL, 'sam'),
    ('l6', 'b1', 28, 'loose, to move under s6', 'todo', 28, 'task', NULL, 'sam'),
    ('t7', 'b1', 29, 'becomes a story', 'todo', 29, 'task', NULL, 'sam'),
    ('k7', 'b1', 30, 'its child', 'todo', 30, 'task', 't7', 'sam'),
    ('s8', 'b1', 31, 'two independent', 'todo', 31, 'story', NULL, 'sam'),
    ('k8a', 'b1', 32, 'one', 'todo', 32, 'task', 's8', 'sam'),
    ('k8b', 'b1', 33, 'two', 'todo', 33, 'task', 's8', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES
    ('k1', 'dev'), ('k2', 'dev'), ('s4', 'dev'), ('k4', 'dev'), ('s5', 'dev'), ('k5', 'dev'),
    ('s6', 'dev'), ('l6', 'dev'), ('t7', 'dev'), ('k7', 'dev'), ('k8a', 'dev'), ('k8b', 'dev');
`);
for (const id of ["r7", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15", "r16", "r17", "r18"]) startRun(id);
const holder = (task: string) => (db.prepare(`SELECT run_id FROM task_claims WHERE task_id = ?`).get(task) as { run_id: string } | undefined)?.run_id ?? null;
const trace = (task: string) =>
  JSON.stringify({
    stage: stage(task),
    assignees: db.prepare(`SELECT user_id FROM task_assignees WHERE task_id = ? ORDER BY user_id`).all(task),
    events: (db.prepare(`SELECT count(*) AS n FROM events WHERE task_id = ?`).get(task) as { n: number }).n,
    version: (db.prepare(`SELECT version FROM boards WHERE id = 'b1'`).get() as { version: number }).version,
    claim: holder(task),
  });

/* Child first. */
t("a story's task is claimed on its own while no lane holds the story", (await claim("r7", "k1")) === "ok");
const untouched = trace("s3");
t("another run is then refused the story, with lane", (await claim("r8", "s3")) === "409 lane");
t("and the refused claim assigned, moved and logged nothing", trace("s3") === untouched);
t("the run holding the task may take its story", (await claim("r7", "s3")) === "ok");
t("and the story's other tasks beside it", (await claim("r7", "k2")) === "ok" && holder("k1") === "r7" && holder("k2") === "r7");
db.prepare(`UPDATE task_claims SET claimed_until = '2026-01-01T00:00:00.000Z' WHERE run_id = 'r7'`).run();
t("an expired claim doesn't keep a lane: another run takes the story", (await claim("r8", "s3")) === "ok");
db.prepare(`UPDATE runs SET status = 'completed' WHERE id = 'r8'`).run();
t("nor does an ended run's: another run takes a task of the story", (await claim("r9", "k1")) === "ok");

/* Two independent tasks of a story nobody holds, by two runs. */
t("two runs may each hold a task of a story nobody holds", (await claim("r10", "k8a")) === "ok" && (await claim("r11", "k8b")) === "ok");
t("and then neither of them, nor a third, may take the story", (await claim("r10", "s8")) === "409 lane" && (await claim("r12", "s8")) === "409 lane");

/* Interleaved: `before` runs another request's whole write just before this one's claim batch. */
const interleaved = (before: () => Promise<unknown>) => {
  const base = d1(db);
  let fired = false;
  return {
    DB: {
      prepare: (sql: string) => base.prepare(sql),
      batch: async (stmts: Array<{ sql: string }>) => {
        if (!fired && stmts.some((s) => /INSERT INTO task_claims/.test(s.sql))) {
          fired = true;
          await before();
        }
        return base.batch(stmts as unknown as D1PreparedStatement[]);
      },
    },
    LIVE,
  } as unknown as typeof env;
};
const claimIn = async (e: typeof env, runId: string, task: string) => {
  try {
    const viewer = as(runId);
    await asAccess(viewer.access!, () => postClaim(e, viewer, task, new Changes()));
    return "ok";
  } catch (error) {
    const err = error as { status?: number; code?: string };
    return `${err.status} ${err.code}`;
  }
};
let inner = "";
const storyRaced = await claimIn(interleaved(async () => (inner = await claim("r13", "k4"))), "r12", "s4");
t("a task claimed between a story's read and its write: the task's claim stands", inner === "ok" && holder("k4") === "r13");
t("and the story's is refused with lane, holding nothing", storyRaced === "409 lane" && holder("s4") === null);
const before5 = trace("k5");
let afterStory = "";
const childRaced = await claimIn(interleaved(async () => {
  inner = await claim("r14", "s5");
  afterStory = trace("k5");
}), "r15", "k5");
t("a story claimed between its task's read and its write: the story's claim stands", inner === "ok" && holder("s5") === "r14");
t("and the task's is refused with lane, changing nothing", childRaced === "409 lane" && trace("k5") === afterStory && JSON.parse(before5).events === JSON.parse(afterStory).events);

/* Planning edits keep the invariant at the write. */
const patch = async (runId: string, task: string, body: unknown) => {
  try {
    const viewer = as(runId);
    await asAccess(viewer.access!, () =>
      patchTask(new Request("https://x.test/", { method: "PATCH", body: JSON.stringify(body) }), env, viewer, task, new Changes()),
    );
    return "ok";
  } catch (error) {
    const err = error as { status?: number; code?: string };
    return `${err.status} ${err.code}`;
  }
};
await claim("r16", "s6");
await claim("r17", "l6");
const parentOf = (task: string) => (db.prepare(`SELECT parent_id FROM tasks WHERE id = ?`).get(task) as { parent_id: string | null }).parent_id;
t("a task one run holds can't be put under a story another run holds", (await patch("r16", "l6", { parentId: "s6" })) === "409 lane" && parentOf("l6") === null);
await claim("r18", "t7");
await claim("r9", "k7");
const level = (task: string) => (db.prepare(`SELECT level FROM tasks WHERE id = ?`).get(task) as { level: string }).level;
t("nor can a held task whose child another run holds become a story", (await patch("r18", "t7", { level: "story" })) === "409 lane" && level("t7") === "task");
t("other edits to the same tasks go through", (await patch("r18", "t7", { title: "renamed" })) === "ok" && (await patch("r17", "l6", { title: "renamed" })) === "ok");
db.prepare(`UPDATE runs SET status = 'completed' WHERE id = 'r17'`).run();
t("once the task's claim ends it can be moved under the story", (await patch("r16", "l6", { parentId: "s6" })) === "ok" && parentOf("l6") === "s6");

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} lane checks passed`);
if (failed) process.exit(1);
