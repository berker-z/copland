/* ============================================================================
   A plan lands whole (COPL-303).
   ----------------------------------------------------------------------------
   Run: npm run check. POST /api/boards/:id/plans (routes/plans.ts) runs for
   real (checks/worker.ts) on the migrations in an in-memory node:sqlite. It
   refuses a plan that is wrong, naming what, before writing any of it;
   writes a good one with every task parked until the batch's last write
   makes them ready; answers a retry with what the first made; leaves nothing
   behind when the batch fails part-way; caps an agent like everywhere else;
   and moves an existing parent the way a create would.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Viewer } from "../src/domain/types.ts";

const { postPlan } = await import("../src/worker/routes/plans.ts");
const { Changes } = await import("../src/worker/live.ts");
const { asAccess } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('kim', 'kim@x.test', 'kim'), ('out', 'out@x.test', 'out');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by, next_number) VALUES ('b1', 'B', 'BB', 'sam', 10), ('b2', 'V', 'VV', 'sam', 1);
  INSERT INTO board_members (board_id, user_id, role) VALUES
    ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor'), ('b1', 'kim', 'editor'), ('b2', 'sam', 'owner'), ('b2', 'dev', 'viewer');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('backlog', 'b1', 'backlog', 0, 'backlog'), ('todo', 'b1', 'todo', 1, 'todo'), ('doing', 'b1', 'doing', 2, 'active'), ('done', 'b1', 'done', 3, 'done'),
    ('v-todo', 'b2', 'todo', 0, 'todo');
  INSERT INTO labels (id, board_id, name) VALUES ('mcp', 'b1', 'mcp');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('old-epic', 'b1', 1, 'a parked epic', 'backlog', 0, 'epic', NULL, 'sam'),
    ('old-story', 'b1', 2, 'a story', 'todo', 0, 'story', NULL, 'sam'),
    ('shared', 'b1', 3, 'unassigned story', 'todo', 1, 'story', NULL, 'sam'),
    ('prior', 'b1', 4, 'already there', 'done', 0, 'task', NULL, 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('old-story', 'dev');

  -- Every insert and stage change of a task, in order, to see what was ready when.
  CREATE TABLE trail (n INTEGER PRIMARY KEY AUTOINCREMENT, what TEXT, task_id TEXT, stage_id TEXT);
  CREATE TRIGGER trail_insert AFTER INSERT ON tasks BEGIN INSERT INTO trail (what, task_id, stage_id) VALUES ('insert', NEW.id, NEW.stage_id); END;
  CREATE TRIGGER trail_move AFTER UPDATE OF stage_id ON tasks BEGIN INSERT INTO trail (what, task_id, stage_id) VALUES ('move', NEW.id, NEW.stage_id); END;
`);
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postPlan>[1];
const sam: Viewer = { user: { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null } };
const dev: Viewer = {
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam.user, grants: [], workFrom: "owner", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", runId: null } satisfies ApiAccess,
};

/** The response's status and body, or a refusal's status and message. */
const post = async (viewer: Viewer, body: unknown, board = "b1") => {
  const request = new Request("https://x.test/api/boards/b1/plans", { method: "POST", body: JSON.stringify(body) });
  try {
    const run = () => postPlan(request, env, viewer, board, new Changes());
    const response = viewer.access ? await asAccess(viewer.access, run) : await run();
    return { status: response.status, body: (await response.json()) as { keys: Record<string, string>; replayed?: boolean; alsoMoved?: Array<{ key: string }> } };
  } catch (error) {
    const e = error as { status?: number; message?: string };
    return { status: e.status ?? 500, message: e.message ?? String(error) };
  }
};
const count = () => (db.prepare(`SELECT count(*) AS n FROM tasks`).get() as { n: number }).n;
const row = (id: string) =>
  db.prepare(`SELECT number, stage_id, parent_id, level FROM tasks WHERE id = ?`).get(id) as { number: number; stage_id: string; parent_id: string | null; level: string };
const idOfKey = (key: string) => (db.prepare(`SELECT id FROM tasks WHERE board_id = 'b1' AND number = ?`).get(Number(key.split("-")[1])) as { id: string }).id;

const story = (id: string, tasks: unknown[], extra: Record<string, unknown> = {}) => ({ id, title: `story ${id}`, assigneeIds: ["dev"], tasks, ...extra });
const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: `task ${id}`, ...extra });

/* ---- refusals: each names what is wrong, and writes nothing ---- */
const refused = async (name: string, body: unknown, words: RegExp, viewer: Viewer = sam, board = "b1") => {
  const before = count();
  const r = await post(viewer, body, board);
  const ok = r.status >= 400 && r.status < 500 && "message" in r && words.test(r.message ?? "") && count() === before;
  if (!ok) console.log(`       ${name}: ${r.status} ${"message" in r ? r.message : JSON.stringify(r.body)}`);
  t(name, ok);
};
const epic = { id: "e", title: "the epic" };
await refused("a task straight under the epic is refused", { epic, tasks: [task("t")] }, /under a story/);
await refused("a story with no assignee is refused", { epic, stories: [story("s", [task("t")], { assigneeIds: [] })] }, /stories\[0\].*0 assignees.*exactly one/);
await refused("a story with two assignees is refused", { epic, stories: [story("s", [], { assigneeIds: ["dev", "kim"] })] }, /2 assignees/);
await refused("a task can't be given assignees of its own", { epic, stories: [story("s", [task("t", { assigneeIds: ["kim"] })])] }, /assigneeIds.*story's one assignee/);
await refused(
  "a dependency loop is refused, naming it",
  { epic, stories: [story("s", [task("a", { dependsOn: ["c"] }), task("b", { dependsOn: ["a"] }), task("c", { dependsOn: ["b"] })])] },
  /loop: "a" → "c" → "b" → "a"|loop: .*"a".*"b".*"c"/,
);
await refused("a story depending on its own epic would wait forever", { epic, stories: [story("s", [], { dependsOn: ["e"] })] }, /holds it/);
await refused("a parent that isn't on the board is refused", { parentId: "nope", stories: [story("s", [])] }, /parentId.*not a task on this board/);
await refused("neither epic nor parent is refused", { stories: [story("s", [])] }, /either an `epic`.*`parentId`/);
await refused("an assignee who isn't on the board is refused", { epic, stories: [story("s", [], { assigneeIds: ["out"] })] }, /"out".*not a member/);
await refused("a label the board hasn't got is refused", { epic, stories: [story("s", [task("t", { labelIds: ["ui"] })])] }, /label "ui"/);
await refused("a temporary id used twice is refused", { epic, stories: [story("s", [task("x")]), story("x", [])] }, /"x" is used twice/);
await refused("a dependency on an id never defined is refused", { epic, stories: [story("s", [task("t", { dependsOn: ["ghost"] })])] }, /"ghost".*neither/);
await refused("a story parent takes tasks, not stories", { parentId: "old-story", stories: [story("s", [])] }, /`tasks`, not `stories`/);
await refused("a story parent needs exactly one assignee", { parentId: "shared", tasks: [task("t")] }, /parent story has 0 assignees/);
await refused("an unknown field is refused", { epic, stories: [story("s", [])], when: "now" }, /`when`/);
await refused("a viewer can't publish", { epic, stories: [story("s", [])] }, /./, dev, "b2");
const kim: Viewer = { user: { id: "kim", kind: "person", email: null, handle: "kim", avatar: null, isAdmin: false, ownerId: null } };
await refused("only an agent's owner gives it work through a plan", { epic, stories: [story("s", [])] }, /owner/, kim);

/* ---- a good plan: written whole, ready last ---- */
db.exec(`DELETE FROM trail`);
const plan = {
  epic: { id: "e", title: "the epic", labelIds: ["mcp"] },
  stories: [
    story("s1", [task("t1"), task("t2", { dependsOn: ["t1"], priority: "high" })]),
    story("s2", [task("t3", { brief: "do it" })], { dependsOn: ["s1", "prior"] }),
  ],
};
const first = await post(dev, plan);
const keys = "body" in first ? first.body.keys : {};
t("a good plan is created and answered with its keys by temporary id", first.status === 201 && Object.keys(keys).sort().join() === "e,s1,s2,t1,t2,t3");
t("keys come from the board's counter in plan order", ["e", "s1", "t1", "t2", "s2", "t3"].every((tmp, i) => keys[tmp] === `BB-${10 + i}`));
t("the board's counter moves past the plan", (db.prepare(`SELECT next_number AS n FROM boards WHERE id = 'b1'`).get() as { n: number }).n === 16);
const ids = Object.fromEntries(Object.entries(keys).map(([tmp, key]) => [tmp, idOfKey(key)]));
t(
  "the shape is the plan's: epic, stories under it, tasks under their story",
  row(ids.e).level === "epic" && row(ids.e).parent_id === null && row(ids.s1).parent_id === ids.e && row(ids.s2).parent_id === ids.e &&
    row(ids.t1).parent_id === ids.s1 && row(ids.t3).parent_id === ids.s2 && row(ids.t2).level === "task" && row(ids.s1).level === "story",
);
const deps = (id: string) => (db.prepare(`SELECT depends_on_id AS d FROM task_dependencies WHERE task_id = ? ORDER BY d`).all(id) as Array<{ d: string }>).map((r) => r.d);
t("dependencies point at the new tasks and at existing ones", deps(ids.t2).join() === ids.t1 && deps(ids.s2).join() === [ids.s1, "prior"].sort().join());
const assignees = (id: string) => (db.prepare(`SELECT user_id AS u FROM task_assignees WHERE task_id = ?`).all(id) as Array<{ u: string }>).map((r) => r.u).join();
t("a story's tasks go to its assignee", assignees(ids.s1) === "dev" && assignees(ids.t1) === "dev" && assignees(ids.t3) === "dev" && assignees(ids.e) === "");
t("labels and priorities land", (db.prepare(`SELECT count(*) AS n FROM task_labels WHERE task_id = ?`).get(ids.e) as { n: number }).n === 1 && (db.prepare(`SELECT priority FROM tasks WHERE id = ?`).get(ids.t2) as { priority: string }).priority === "high");
t("every task of the plan ends up ready", Object.values(ids).every((id) => row(id).stage_id === "todo"));
const trail = db.prepare(`SELECT n, what, task_id, stage_id FROM trail ORDER BY n`).all() as Array<{ n: number; what: string; task_id: string; stage_id: string }>;
const inserts = trail.filter((r) => r.what === "insert");
const lastInsert = Math.max(...inserts.map((r) => r.n));
const readyAt = trail.filter((r) => r.what === "move" && r.stage_id === "todo");
t("each task goes in parked", inserts.length === 6 && inserts.every((r) => r.stage_id === "backlog"));
t("they are made ready only after the whole plan exists", readyAt.length === 6 && readyAt.every((r) => r.n > lastInsert));
t("each is logged as created", (db.prepare(`SELECT count(*) AS n FROM events WHERE kind = 'task.created' AND task_id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(Object.values(ids))) as { n: number }).n === 6);

/* ---- the retry ---- */
const before = count();
const again = await post(dev, plan);
t("the same plan sent again makes nothing new and answers the same keys", count() === before && "body" in again && again.body.replayed === true && JSON.stringify(again.body.keys) === JSON.stringify(keys));
const keyed = { ...plan, idempotencyKey: "plan-1" };
const k1 = await post(dev, keyed);
const k2 = await post(dev, { ...keyed, epic: { id: "e", title: "renamed in the retry" } });
t("with an idempotency key, a retry under the same key is answered by the first", count() === before + 6 && "body" in k1 && "body" in k2 && JSON.stringify(k1.body.keys) === JSON.stringify(k2.body.keys) && k2.body.replayed === true);
t("the same plan from someone else is theirs to make", (await post(sam, plan)).status === 201 && count() === before + 12);
/* Two copies at once: the second's batch fails on the plan's key and is answered with the first's. */
const racing = { epic: { id: "e", title: "raced" }, stories: [story("s", [])] };
const [r1, r2] = await Promise.all([post(dev, racing), post(dev, racing)]);
t("two copies sent at once make it once", count() === before + 14 && "body" in r1 && "body" in r2 && JSON.stringify(r1.body.keys) === JSON.stringify(r2.body.keys));

/* ---- a failure part-way leaves nothing ---- */
db.exec(`CREATE TRIGGER explode BEFORE INSERT ON task_dependencies BEGIN SELECT RAISE(ABORT, 'disk on fire'); END;`);
const n = count();
const plans = () => (db.prepare(`SELECT count(*) AS n FROM plans`).get() as { n: number }).n;
const plansBefore = plans();
const counter = (db.prepare(`SELECT next_number AS n FROM boards WHERE id = 'b1'`).get() as { n: number }).n;
const broken = { epic: { id: "e", title: "doomed" }, stories: [story("s", [task("a"), task("b", { dependsOn: ["a"] })])] };
const failed = await post(dev, broken);
t(
  "a batch that fails part-way writes nothing, not even the plan's key",
  failed.status === 500 && count() === n && (db.prepare(`SELECT next_number AS n FROM boards WHERE id = 'b1'`).get() as { n: number }).n === counter &&
    plans() === plansBefore,
);
db.exec(`DROP TRIGGER explode`);
t("so sending it again then works", (await post(dev, broken)).status === 201 && count() === n + 4);

/* ---- under an existing parent ---- */
const underEpic = await post(dev, { parentId: "old-epic", stories: [story("s", [task("t")])] });
t("stories under a parked epic bring it back to todo", underEpic.status === 201 && row("old-epic").stage_id === "todo" && "body" in underEpic && underEpic.body.alsoMoved?.[0]?.key === "BB-1");
const underStory = await post(dev, { parentId: "old-story", tasks: [task("a"), task("b", { dependsOn: ["a"] })] });
const sk = "body" in underStory ? underStory.body.keys : {};
t("tasks under an existing story go to its assignee", underStory.status === 201 && assignees(idOfKey(sk.a)) === "dev" && row(idOfKey(sk.b)).parent_id === "old-story");

let failures = 0;
for (const [name, pass] of cases) {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failures}/${cases.length} plan checks passed`);
if (failures) process.exit(1);
