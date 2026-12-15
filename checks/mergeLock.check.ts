/* ============================================================================
   One merge at a time per repo (COPL-230): routes/mergeLock.ts and the rules
   in domain/mergeLock.ts.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in an in-memory node:sqlite. A run takes the lock by a task it
   holds; the next is queued, first come first served, and keeps its place
   when its run ends; letting go, a run finishing, a run dying, the ceiling,
   and a turn not taken in time each move the line on, and whoever's turn
   comes is announced on its board.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";
import type { MergeLock, MergeTake } from "../src/domain/mergeLock.ts";

const { postMergeLock, deleteMergeLock, getMergeLock } = await import("../src/worker/routes/mergeLock.ts");
const { postClaim, postRunFinish } = await import("../src/worker/routes/runs.ts");
const { sweepStaleRuns, sweepStranded } = await import("../src/worker/deadRuns.ts");
const { mergeLine, MERGE_LOCK_MAX_MS, MERGE_TURN_MS } = await import("../src/domain/mergeLock.ts");
const { Changes } = await import("../src/worker/live.ts");
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { getTask } = await import("../src/worker/routes/tasks.ts");
const { getBoard } = await import("../src/worker/routes/boards.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");
const { asAccess } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

/* The rules alone. */
const row = (taskId: string, over: Partial<Parameters<typeof mergeLine>[0][number]> = {}) => ({
  taskId,
  userId: "dev",
  runId: null,
  queuedAt: "2026-12-14T10:00:00.000Z",
  heldSince: null,
  turnSince: null,
  runLive: false,
  ...over,
});
const now = Date.parse("2026-12-14T10:10:00.000Z");
const live = mergeLine([row("h", { runId: "r", heldSince: "2026-12-14T10:05:00.000Z", runLive: true }), row("q2", { queuedAt: "2026-12-14T10:02:00.000Z" }), row("q1")], now);
t("a live holder holds, and the queue is in the order it came", live.holder?.taskId === "h" && live.queue.map((r) => r.taskId).join() === "q1,q2");
t("a holder whose run isn't live is dropped", mergeLine([row("h", { runId: "r", heldSince: "2026-12-14T10:05:00.000Z" })], now).dropped.join() === "h");
const old = new Date(now - MERGE_LOCK_MAX_MS - 1000).toISOString();
t("a holder past the ceiling is dropped", mergeLine([row("h", { runId: "r", heldSince: old, runLive: true })], now).dropped.join() === "h");
const late = new Date(now - MERGE_TURN_MS - 1000).toISOString();
t("a turn not taken in time is dropped", mergeLine([row("q", { turnSince: late })], now).dropped.join() === "q");

/* The routes. */
const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam'), ('b2', 'C', 'CC', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor'), ('b2', 'sam', 'owner'), ('b2', 'dev', 'editor');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES
    ('r1', 'b1', 'sam/app', 'sam', '2026-01-01T00:00:00.000Z'),
    ('r2', 'b2', 'sam/app', 'sam', '2026-01-01T00:00:00.000Z'), ('r3', 'b2', 'sam/site', 'sam', '2026-01-02T00:00:00.000Z');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done'),
    ('todo2', 'b2', 'todo', 0, 'todo'), ('doing2', 'b2', 'doing', 1, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, created_by) VALUES
    ('s1', 'b1', 1, 'lane one', 'todo', 0, 'story', 'sam'),
    ('s2', 'b1', 2, 'lane two', 'todo', 1, 'story', 'sam'),
    ('s3', 'b1', 3, 'lane three', 'todo', 2, 'story', 'sam'),
    ('s4', 'b1', 4, 'lane four', 'todo', 3, 'story', 'sam'),
    ('lone', 'b2', 1, 'a lone task', 'todo2', 0, 'task', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('s1', 'dev'), ('s2', 'dev'), ('s3', 'dev'), ('s4', 'dev'), ('lone', 'dev');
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
const startRun = (id: string) =>
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(id, `rh-${id}`);
const claim = async (runId: string, task: string) => {
  const viewer = as(runId);
  await asAccess(viewer.access!, () => postClaim(env, viewer, task, new Changes()));
};
/** What a call answered, or "status code" when it was refused; the tasks announced on boards go in `heard`. */
let heard: string[] = [];
const call = async <T>(f: (changes: InstanceType<typeof Changes>) => Promise<Response>): Promise<T | string> => {
  const changes = new Changes();
  try {
    const r = await f(changes);
    heard = [...changes.events(null).values()].flat().flatMap((e) => (e as { tasks?: string[] }).tasks ?? []);
    return (await r.json()) as T;
  } catch (error) {
    const e = error as { status?: number; code?: string };
    return `${e.status} ${e.code ?? ""}`.trim();
  }
};
const body = (b: object) => new Request("https://x.test/", { method: "POST", body: JSON.stringify(b) });
const take = (runId: string, task: string, b: object = {}) => call<MergeTake>((ch) => postMergeLock(body(b), env, as(runId), task, ch));
const release = (runId: string, task: string, b: object = {}) =>
  call<{ released: boolean; lock: MergeLock }>((ch) => deleteMergeLock(body(b), env, as(runId), task, ch));
const show = async (task: string) => ((await call<{ locks: MergeLock[] }>(() => getMergeLock(env, as("ra"), task))) as { locks: MergeLock[] }).locks;
const took = (r: MergeTake | string) => (typeof r === "string" ? r : `${r.held ? "held" : `queued ${r.position}`}`);

for (const r of ["ra", "rb", "rc", "rd"]) startRun(r);
t("a run without a claim on the task is refused", (await take("ra", "s1")) === "409 not_claimed");
await claim("ra", "s1");
await claim("rb", "s2");
await claim("rc", "s3");
await claim("rd", "s4");
t("another run of the same agent, without the claim, is refused", (await take("rb", "s1")) === "409 not_claimed");
const first = await take("ra", "s1");
t("the first to ask holds it", took(first) === "held" && typeof first !== "string" && first.repo === "sam/app");
t("taking it is announced on the task", heard.includes("s1"));
const second = await take("rb", "s2");
t("the next is queued first in line", took(second) === "queued 1");
t("and told who holds it", typeof second !== "string" && second.lock.holder?.key === "BB-1" && second.lock.holder.handle === "sam/dev");
/* COPL-307: the answer says what to do now, so the procedure needn't come from the guide. */
t("the holder is told to finish under the lock: fetch, check, land, release", typeof first !== "string" && ["git fetch", "action: check", "action: release"].every((w) => first.next.includes(w)));
t("a supervised run that is queued is told to hand off and finish", typeof second !== "string" && /Queued at position 1/.test(second.next) && second.next.includes("Write a handoff on BB-2") && second.next.includes("finish_run { status: completed, handoff: true }"));
const chatTake = await call<MergeTake>((ch) => postMergeLock(body({}), env, { ...as("rb"), access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", interactiveRunId: "rb" } }, "s2", ch));
t("a chat session that is queued is told to tell the person and take it again later", typeof chatTake !== "string" && chatTake.next.includes("tell the person") && !chatTake.next.includes("finish_run"));
t("taking again while queued keeps the place", took(await take("rb", "s2")) === "queued 1");
t("taking again while holding still holds", took(await take("ra", "s1")) === "held");
t("a third waits behind the second", took(await take("rc", "s3")) === "queued 2");
const shown = await show("s1");
t("show names the holder and the queue in order", shown.length === 1 && shown[0].holder?.key === "BB-1" && shown[0].queue.map((p) => p.key).join() === "BB-2,BB-3");
t("show on another board with the same repo sees the same lock", (await show("lone")).some((l) => l.repo === "sam/app" && l.holder?.key === "BB-1"));

/* Letting go: the next one's turn comes, and nobody behind it jumps the line. */
const let_go = await release("ra", "s1");
t("letting go says so", typeof let_go !== "string" && let_go.released && let_go.lock.holder === null);
t("the next one's turn comes, announced on its task", typeof let_go !== "string" && !!let_go.lock.queue[0].turnSince && heard.includes("s2"));
t("the one behind it can't take the free lock out of turn", took(await take("rc", "s3")) === "queued 2");
t("the one whose turn it is takes it", took(await take("rb", "s2")) === "held");

/* A place is the task's: the run ending keeps a queued place, and drops a held one. */
t("a fourth queues", took(await take("rd", "s4")) === "queued 2");
const finish = await call((ch) => postRunFinish(body({ status: "completed", handoff: true }), env, as("rd"), "rd", ch));
t("its run hands off", typeof finish !== "string");
t("its place stays when its run ends", (await show("s4"))[0].queue.some((p) => p.key === "BB-4"));
await call((ch) => postRunFinish(body({ status: "completed" }), env, as("rb"), "rb", ch));
const afterFinish = (await show("s1"))[0];
t("a holder's run finishing lets go", afterFinish.holder === null);
t("and the next in line hears its turn", !!afterFinish.queue[0].turnSince && afterFinish.queue[0].key === "BB-3");

/* A dead holder: its lock goes with its lease, and the sweep lets the next one know. */
t("the next takes it", took(await take("rc", "s3")) === "held");
const long = new Date(Date.now() - 60 * 60_000).toISOString();
db.prepare(`UPDATE runs SET last_seen_at = ? WHERE id = 'rc'`).run(long);
db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE run_id = 'rc'`).run(long);
await sweepStaleRuns(env, ctx);
const afterDeath = (await show("s1"))[0];
t("a dead holder's lock goes with the sweep", afterDeath.holder === null && afterDeath.queue[0]?.key === "BB-4" && !!afterDeath.queue[0].turnSince);

/* The queued story waits with no run, and the stranded sweep leaves it be. */
db.prepare(`UPDATE tasks SET stage_id = 'doing', updated_at = ? WHERE id = 's4'`).run(long);
db.prepare(`DELETE FROM task_claims WHERE task_id = 's4'`).run();
const moved = await sweepStranded(env, new Changes());
t("a story waiting for its merge turn isn't stranded", !moved.includes("s4"));

/* A turn not taken in time: the place goes, and the lock is anyone's. */
db.prepare(`UPDATE merge_turns SET turn_since = ? WHERE task_id = 's4'`).run(new Date(Date.now() - MERGE_TURN_MS - 60_000).toISOString());
await call((ch) => postRunFinish(body({ status: "completed" }), env, as("ra"), "ra", ch));
startRun("re");
await claim("re", "s1");
t("a turn not taken in time goes, and the next caller holds it", took(await take("re", "s1")) === "held" && !(await show("s1"))[0].queue.length);

/* The ceiling. */
startRun("rf");
await claim("rf", "s2");
t("while it holds, another queues", took(await take("rf", "s2")) === "queued 1");
db.prepare(`UPDATE merge_turns SET held_since = ? WHERE task_id = 's1'`).run(new Date(Date.now() - MERGE_LOCK_MAX_MS - 60_000).toISOString());
t("held past the ceiling, the next in line has it", took(await take("rf", "s2")) === "held");

/* A lock shared with a board the caller isn't on names nothing of that board. */
db.exec(`DELETE FROM board_members WHERE board_id = 'b1' AND user_id = 'dev'`);
startRun("rh");
await claim("rh", "lone");
const hidden = (await show("lone")).find((l) => l.repo === "sam/app");
t("a place on a board the caller isn't on says only that it is there", hidden?.holder?.key === "another board" && hidden.holder.handle === "");
db.exec(`INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'dev', 'editor')`);
await call((ch) => postRunFinish(body({ status: "completed" }), env, as("rh"), "rh", ch));

/* Repos. */
startRun("rg");
await claim("rg", "lone");
t("a board with two repos needs one named", (await take("rg", "lone")) === "400");
t("a repo not on the board is refused", (await take("rg", "lone", { repo: "sam/other" })) === "400");
t("a lone task takes a lock by itself, per repo", took(await take("rg", "lone", { repo: "SAM/SITE" })) === "held");
t("the other repo's lock is apart", (await show("lone")).find((l) => l.repo === "sam/app")?.holder?.key === "BB-2");
const none = await release("rg", "lone", { repo: "sam/site" });
t("letting go of what it holds", typeof none !== "string" && none.released);
const again = await release("rg", "lone", { repo: "sam/site" });
t("letting go of nothing says so", typeof again !== "string" && !again.released);

/* Letting go is the holding run's (COPL-290): a run's secret never releases another run's claim, place or run,
   even of the same agent; the agent's token (its launcher) and the person still may. */
const { deleteClaim, getRun } = await import("../src/worker/routes/runs.ts");
db.exec(`
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, created_by) VALUES ('t9', 'b1', 9, 'let go', 'todo', 9, 'task', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('t9', 'dev');
`);
for (const r of ["rj", "rk"]) startRun(r);
const launcher: Viewer = { ...as("rj"), access: { tokenId: "tk", kind: "personal", scope: "write", via: "box" } };
const readOnly: Viewer = { ...as("rj"), access: { tokenId: "tk", kind: "personal", scope: "read", via: "box" } };
const samApp: Viewer = { user: sam };
const holderOf = (task: string) => (db.prepare(`SELECT run_id FROM task_claims WHERE task_id = ?`).get(task) as { run_id: string } | undefined)?.run_id ?? null;
const version = () => (db.prepare(`SELECT version FROM boards WHERE id = 'b1'`).get() as { version: number }).version;
const letGo = (viewer: Viewer, task: string) => call((ch) => deleteClaim(env, viewer, task, ch));
await claim("rj", "t9");
const v0 = version();
t("another run of the same agent can't release a run's claim", (await letGo(as("rk"), "t9")) === "404" && holderOf("t9") === "rj");
t("and the refusal leaves the board's version as it was", version() === v0);
t("nor can someone else who isn't its principal", (await letGo(samApp, "t9")) === "404" && holderOf("t9") === "rj");
t("a read-only token is refused before the route", (() => {
  try {
    requireWriteScope(readOnly, "DELETE");
    return false;
  } catch (error) {
    return (error as { status?: number }).status === 403;
  }
})());
t("the run releases its own claim", typeof (await letGo(as("rj"), "t9")) !== "string" && holderOf("t9") === null && version() === v0 + 1);
await claim("rj", "t9");
t("the agent's own token, as its launcher, may step in", typeof (await letGo(launcher, "t9")) !== "string" && holderOf("t9") === null);

/* A place for the merge lock, the same way. */
await claim("rj", "t9");
t("the run queues for the lock", took(await take("rj", "t9")) === "queued 1");
const placeOf = () => !!db.prepare(`SELECT 1 FROM merge_turns WHERE task_id = 't9'`).get();
t("another run of the agent can't let go of its place", (await release("rk", "t9")) === "409 not_claimed" && placeOf());
const own = await release("rj", "t9");
t("the run holding the task lets go of it", typeof own !== "string" && own.released && !placeOf());
await take("rj", "t9");
const byLauncher = await call<{ released: boolean }>((ch) => deleteMergeLock(body({}), env, launcher, "t9", ch));
t("the agent's token may let go of it too", typeof byLauncher !== "string" && byLauncher.released && !placeOf());

/* And a run itself: another run's secret can neither read nor finish it. */
t("another run can't read a run", (await call(() => getRun(env, as("rk"), "rj"))) === "404");
t("nor finish it", (await call((ch) => postRunFinish(body({ status: "failed" }), env, as("rk"), "rj", ch))) === "404" && holderOf("t9") === "rj");
t("its launcher can", typeof (await call((ch) => postRunFinish(body({ status: "completed" }), env, launcher, "rj", ch))) !== "string" && holderOf("t9") === null);

/* Through /mcp, as a client calls it: initialize, tools/list, then merge_lock with a write run and a read-only token. */
const mcpApi = (viewer: Viewer): ApiCall => async <T>(method: string, path: string, b?: unknown): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    let res: Response | null = null;
    let m: RegExpExecArray | null;
    const ch = new Changes();
    if (method === "GET" && (m = /^\/api\/boards\/([^/?]+)$/.exec(path))) res = await getBoard(env, viewer, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/?]+)$/.exec(path))) res = await getTask(env, viewer, m[1]);
    else if ((m = /^\/api\/tasks\/([^/]+)\/merge-lock$/.exec(path))) {
      if (method === "POST") res = await asAccess(viewer.access!, () => postMergeLock(body(b ?? {}), env, viewer, m![1], ch));
      else if (method === "DELETE") res = await deleteMergeLock(body(b ?? {}), env, viewer, m[1], ch);
      else if (method === "GET") res = await getMergeLock(env, viewer, m[1]);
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
  return (await (await handleMcp(request, viewer, mcpApi(viewer), async () => {}, "https://x.test")).json()) as {
    result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean; serverInfo?: unknown };
  };
};
const tool = async (viewer: Viewer, args: object) => {
  const out = await rpc(viewer, "tools/call", { name: "merge_lock", arguments: args });
  return { error: out.result.isError === true, text: out.result.content?.[0].text ?? "" };
};
startRun("ri");
await claim("ri", "s3");
t("initialize answers", !!(await rpc(as("ri"), "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } })).result.serverInfo);
t("tools/list has merge_lock", !!(await rpc(as("ri"), "tools/list")).result.tools?.some((x) => x.name === "merge_lock"));
const queuedByTool = await tool(as("ri"), { task: "BB-3" });
t("merge_lock takes by key, queued behind the holder", !queuedByTool.error && (JSON.parse(queuedByTool.text) as MergeTake).position === 1);
const shownByTool = await tool(as("ri"), { task: "BB-3", action: "show" });
t("merge_lock show lists the queue", !shownByTool.error && (JSON.parse(shownByTool.text) as { locks: MergeLock[] }).locks[0].queue.some((p) => p.key === "BB-3"));
const releasedByTool = await tool(as("ri"), { task: "BB-3", action: "release" });
t("merge_lock release leaves the queue", !releasedByTool.error && (JSON.parse(releasedByTool.text) as { released: boolean }).released);
const reader = { user: sam, access: { tokenId: "tk-ro", scope: "read", kind: "personal", via: "check", runId: null } } as unknown as Viewer;
db.exec(`INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash) VALUES ('tk-ro', 'sam', 'personal', 'ro', 'read', 'h-ro')`);
const refusedRead = await tool(reader, { task: "BB-3" });
t("a read-only token is refused take", refusedRead.error);
t("and may show", !(await tool(reader, { task: "BB-3", action: "show" })).error);
t("a bad action is refused by the schema", (await tool(as("ri"), { task: "BB-3", action: "grab" })).error);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} merge lock checks passed`);
if (failed) process.exit(1);
