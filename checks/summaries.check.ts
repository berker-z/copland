/* ============================================================================
   Task summaries leave out what says nothing (COPL-313): summarize() in
   src/worker/mcp.ts sends start, due and assignees only when set, never
   start: null, due: null or assignees: []. Counts stay: comments: 0 is an
   answer. The task's url is on get_task alone (COPL-315), and status
   is left to category (COPL-316).
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in an in-memory node:sqlite, and get_task, list_tasks, get_board,
   my_work and the writes through handleMcp on them.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";

const { Changes } = await import("../src/worker/live.ts");
const { getTask, patchTask, postTask } = await import("../src/worker/routes/tasks.ts");
const { getMyWork } = await import("../src/worker/routes/work.ts");
const { getBoard, getBoards } = await import("../src/worker/routes/boards.ts");
const { getComments } = await import("../src/worker/routes/comments.ts");
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk-sam', 'sam', 'personal', 'sam', 'write', 'h-sam', NULL);
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done');
`);
const env = { DB: d1(db) } as unknown as Parameters<typeof patchTask>[1];
const sam = {
  user: { id: "sam", kind: "person", email: "sam@x.test", handle: "sam", avatar: null, isAdmin: false, ownerId: null },
  access: { tokenId: "tk-sam", scope: "write", kind: "personal", client: null },
} as unknown as Viewer;
const changes = new Changes();

const api: ApiCall = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  try {
    requireWriteScope(sam, method);
    const r = (b: unknown) => new Request("https://x.test/", { method, body: JSON.stringify(b ?? {}) });
    let res: Response | null = null;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/boards") res = await getBoards(env, sam);
    else if (method === "GET" && (m = /^\/api\/boards\/([^/?]+)$/.exec(path))) res = await getBoard(env, sam, m[1]);
    else if (method === "POST" && (m = /^\/api\/boards\/([^/]+)\/tasks$/.exec(path))) res = await postTask(r(body), env, sam, m[1], changes);
    else if (method === "GET" && path === "/api/tasks/mine") res = await getMyWork(env, sam);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/?]+)$/.exec(path))) res = await getTask(env, sam, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/]+)\/comments$/.exec(path))) res = await getComments(env, sam, m[1]);
    else if (method === "PATCH" && (m = /^\/api\/tasks\/([^/]+)$/.exec(path))) res = await patchTask(r(body), env, sam, m[1], changes);
    if (!res) throw new Error(`no route ${method} ${path}`);
    return (await res.json()) as T;
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const tool = async (name: string, args: Record<string, unknown>) => {
  const request = new Request("https://x.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const out = (await (await handleMcp(request, sam, api, async () => {}, "https://x.test")).json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  if (out.result.isError) throw new Error(out.result.content[0].text);
  return JSON.parse(out.result.content[0].text) as Record<string, unknown>;
};

/* A bare task: unassigned, no start, no due. */
const created = (await tool("create_task", { board: "BB", title: "bare", start: null })).created as Record<string, unknown>;
const bare = await tool("get_task", { task: created.key });
t("get_task on an unassigned task with no dates has no start key", !("start" in bare));
t("nor a due key", !("due" in bare));
t("nor an assignees key", !("assignees" in bare));
t("create_task's summary leaves them out too", !("start" in created) && !("due" in created) && !("assignees" in created));
const { brief: _brief, thread: _thread, ...summary } = bare;
t("no summary field is null or an empty list", Object.values(summary).every((v) => v !== null && !(Array.isArray(v) && v.length === 0)));
t("a count of nothing stays: comments: 0", bare.comments === 0);
t("level and priority are always there", typeof bare.level === "string" && typeof bare.priority === "string");

/* The same task once set says so. */
await tool("update_task", { task: created.key, start: "2026-01-02", due: "2026-02-03", assignees: ["me"] });
const full = await tool("get_task", { task: created.key });
t("a set start is there", full.start === "2026-01-02");
t("a set due is there", full.due === "2026-02-03");
t("set assignees are there", JSON.stringify(full.assignees) === JSON.stringify(["@sam"]));

/* In a list, each summary the same way. */
await tool("create_task", { board: "BB", title: "another", start: null });
const listed = (await tool("list_tasks", {})).tasks as Array<Record<string, unknown>>;
const another = listed.find((s) => s.title === "another");
t("list_tasks leaves them out of an unset task", !!another && !("start" in another) && !("due" in another) && !("assignees" in another));
t("and keeps them on a set one", listed.some((s) => s.title === "bare" && s.due === "2026-02-03"));

/* The task's link (COPL-315): only get_task has it, where someone asks for it. */
t("get_task has the task's url", bare.url === `https://x.test/b/BB?task=${created.key}`);
t("list_tasks' summaries carry no url", listed.length > 0 && listed.every((s) => !("url" in s)));
t("nor create_task's", !("url" in created));
const updated = (await tool("update_task", { task: created.key, title: "bare again" })).updated as Record<string, unknown>;
t("nor update_task's", !!updated && !("url" in updated));
const boardTasks = (await tool("get_board", { board: "BB" })).tasks as Array<Record<string, unknown>>;
t("nor get_board's", boardTasks.length > 0 && boardTasks.every((s) => !("url" in s)));
const work = await tool("my_work", {});
const worked = Object.values(work).flatMap((v) => (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []));
t("nor my_work's", worked.length > 0 && worked.every((s) => !("url" in s)));

/* No status beside category (COPL-316): category already says whether it is open. */
t("get_task has no status", !("status" in bare) && bare.category === "todo");
t("nor list_tasks' summaries", listed.every((s) => !("status" in s) && typeof s.category === "string"));
const closed = (await tool("move_task", { task: created.key, stage: "done" })).moved as Record<string, unknown>;
t("a closed task reads as closed by its category", !("status" in closed) && closed.category === "done");
const closedListed = ((await tool("list_tasks", { status: "done" })).tasks as Array<Record<string, unknown>>).map((s) => s.key);
t("the status filter still works on input", JSON.stringify(closedListed) === JSON.stringify([created.key]));

/* --------------------------------------------------------------- report -- */

const failed = cases.filter(([, pass]) => !pass);
for (const [name, pass] of cases) if (!pass) console.error(`FAIL ${name}`);
console.log(`${cases.length - failed.length}/${cases.length} summary checks passed`);
if (failed.length) process.exit(1);
