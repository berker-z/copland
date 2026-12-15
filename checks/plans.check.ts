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

/* ---- through /mcp, as a client calls it (COPL-304): a write token, then a read-only one ---- */
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");
const { getBoards, getBoard } = await import("../src/worker/routes/boards.ts");
const { getTask } = await import("../src/worker/routes/tasks.ts");
type ApiCall = import("../src/worker/mcp.ts").ApiCall;
const api = (viewer: Viewer): ApiCall => async <T>(method: string, path: string, b?: unknown): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    let res: Response | null = null;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/boards") res = await getBoards(env, viewer);
    else if (method === "GET" && (m = /^\/api\/boards\/([^/?]+)$/.exec(path))) res = await getBoard(env, viewer, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/?]+)$/.exec(path))) res = await getTask(env, viewer, m[1]);
    else if (method === "POST" && (m = /^\/api\/boards\/([^/]+)\/plans$/.exec(path))) {
      const request = new Request(`https://x.test${path}`, { method, body: JSON.stringify(b) });
      res = await asAccess(viewer.access!, () => postPlan(request, env, viewer, m![1], new Changes()));
    }
    if (!res) throw new Error(`no route ${method} ${path}`);
    return (await res.json()) as T;
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const rpc = async (viewer: Viewer, method: string, params: object = {}) => {
  const request = new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await (await handleMcp(request, viewer, api(viewer), async () => {}, "https://x.test")).json()) as {
    result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean; serverInfo?: unknown };
  };
};
const publish = async (viewer: Viewer, args: object) => {
  const out = await rpc(viewer, "tools/call", { name: "publish_plan", arguments: args });
  return { error: out.result.isError === true, text: out.result.content?.[0].text ?? "" };
};
t("initialize answers", !!(await rpc(dev, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } })).result.serverInfo);
t("tools/list has publish_plan", !!(await rpc(dev, "tools/list")).result.tools?.some((x) => x.name === "publish_plan"));
const viaTool = {
  board: "BB",
  parent: "BB-1",
  stories: [
    { id: "api", title: "the api", assignee: "me", labels: ["mcp"], tasks: [{ id: "route", title: "a route" }, { title: "its tests", depends_on: ["route"] }] },
    { title: "the ui", assignee: "@sam/dev", depends_on: ["api", "BB-4"], tasks: [{ title: "a screen" }] },
  ],
};
const n2 = count();
const published = await publish(dev, viaTool);
const out = published.error ? null : (JSON.parse(published.text) as { keys: Record<string, string> });
t(
  "publish_plan publishes by keys, names and its own ids, and answers keys by id",
  !!out && count() === n2 + 5 && Object.keys(out.keys).sort().join() === "api,route,s1.t2,s2,s2.t1",
);
if (out) {
  t("depends_on names plan ids and board keys alike", deps(idOfKey(out.keys["s1.t2"])).join() === idOfKey(out.keys.route) && deps(idOfKey(out.keys.s2)).join() === [idOfKey(out.keys.api), "prior"].sort().join());
  t("labels and assignees by name", assignees(idOfKey(out.keys["s1.t2"])) === "dev" && (db.prepare(`SELECT count(*) AS n FROM task_labels WHERE task_id = ?`).get(idOfKey(out.keys.api)) as { n: number }).n === 1);
}
const retried = await publish(dev, viaTool);
t("the same call again makes nothing new", !retried.error && count() === n2 + 5 && JSON.parse(retried.text).replayed === true);
const wrong = await publish(dev, { board: "BB", parent: "BB-1", stories: [{ title: "no one", tasks: [{ title: "x" }] }] });
t("a route refusal comes back as the tool's error, naming it", wrong.error && /0 assignees/.test(wrong.text) && count() === n2 + 5);
const typo = await publish(dev, { board: "BB", parent: "BB-1", stories: [{ title: "s", assignee: "me", tasks: [{ title: "x", assignees: ["me"] }] }] });
t("an unknown field in a task is refused by the tool", typo.error && /"assignees"/.test(typo.text));
db.exec(`INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash) VALUES ('tk-ro', 'dev', 'personal', 'ro', 'read', 'h-ro')`);
const reader: Viewer = { ...dev, access: { tokenId: "tk-ro", kind: "personal", scope: "read", via: "check", runId: null } };
const ro = await publish(reader, { ...viaTool, idempotency_key: "read-only" });
t("a read-only token can't publish", ro.error && count() === n2 + 5);

let failures = 0;
for (const [name, pass] of cases) {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failures}/${cases.length} plan checks passed`);
if (failures) process.exit(1);
