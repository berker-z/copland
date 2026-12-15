/* ============================================================================
   The pre-merge check (COPL-297): GET /api/tasks/:id/merge-check, and the
   MCP's merge_lock { action: check }.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real on the migrations in an
   in-memory node:sqlite; GitHub's head of main is a stub. Only the run that
   holds the task and a valid hold on its repo's lock passes, with no
   review_first and main where it checked it: a run replaced, a hold expired
   or queued, review_first set after the fact, and a main that moved on each
   fail, and say why.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";
import type { MergeCheck } from "../src/domain/mergeLock.ts";

const { postMergeLock, getMergeCheck, MERGE_CHECK_ADVISORY } = await import("../src/worker/routes/mergeLock.ts");
const { postClaim } = await import("../src/worker/routes/runs.ts");
const { MERGE_LOCK_MAX_MS } = await import("../src/domain/mergeLock.ts");
const { Changes } = await import("../src/worker/live.ts");
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { getTask } = await import("../src/worker/routes/tasks.ts");
const { getBoard } = await import("../src/worker/routes/boards.ts");
const { asAccess, requireWriteScope } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash) VALUES ('tk-ro', 'sam', 'personal', 'ro', 'read', 'h-ro');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam'), ('b2', 'G', 'GG', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor'), ('b2', 'sam', 'owner'), ('b2', 'dev', 'editor');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/app', 'sam', '2026-01-01T00:00:00.000Z');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at, kind) VALUES ('r2', 'b2', 'git/host/proj', 'sam', '2026-01-01T00:00:00.000Z', 'git');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done'),
    ('todo2', 'b2', 'todo', 0, 'todo'), ('doing2', 'b2', 'doing', 1, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, created_by) VALUES
    ('s1', 'b1', 1, 'a lone task', 'todo', 0, 'task', NULL, 'sam'),
    ('s2', 'b1', 2, 'another', 'todo', 1, 'task', NULL, 'sam'),
    ('st', 'b1', 3, 'a story', 'todo', 2, 'story', NULL, 'sam'),
    ('k1', 'b1', 4, 'its task', 'todo', 3, 'task', 'st', 'sam'),
    ('g1', 'b2', 1, 'on a plain remote', 'todo2', 0, 'task', NULL, 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('s1', 'dev'), ('s2', 'dev'), ('st', 'dev'), ('k1', 'dev'), ('g1', 'dev');
`);
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postClaim>[0];
const sam: Viewer["user"] = { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const as = (runId: string): Viewer => ({
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam, grants: [], workFrom: "members", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", runId } satisfies ApiAccess,
});
const reader = { user: sam, access: { tokenId: "tk-ro", scope: "read", kind: "personal", via: "check", runId: null } } as unknown as Viewer;
const startRun = (id: string) =>
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(id, `rh-${id}`);
const claim = async (runId: string, task: string) => {
  const viewer = as(runId);
  const r = await asAccess(viewer.access!, () => postClaim(env, viewer, task, new Changes()));
  return ((await r.json()) as { claimed?: unknown; refused?: string }).refused ?? "claimed";
};
const body = (b: object) => new Request("https://x.test/", { method: "POST", body: JSON.stringify(b) });
const take = async (runId: string, task: string) => {
  const viewer = as(runId);
  const r = (await (await asAccess(viewer.access!, () => postMergeLock(body({}), env, viewer, task, new Changes()))).json()) as { held: boolean; position: number };
  return r.held ? "held" : `queued ${r.position}`;
};
const killRun = (id: string) => {
  const long = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(`UPDATE runs SET last_seen_at = ? WHERE id = ?`).run(long, id);
  db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE run_id = ?`).run(long, id);
};

/* GitHub's head of main, as the App would read it. */
const MAIN = "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0";
let githubReads = 0;
const head = async () => (githubReads++, MAIN);
const check = async (viewer: Viewer, task: string, query = ""): Promise<MergeCheck> =>
  (await (await getMergeCheck(new Request(`https://x.test/api/tasks/${task}/merge-check${query}`), env, viewer, task, head)).json()) as MergeCheck;
const named = (c: MergeCheck, name: string) => c.checks.find((x) => x.name === name)!;

for (const r of ["ra", "rb", "rc", "rd"]) startRun(r);

/* The run that holds the task and the lock, main where it checked it: passes. */
await claim("ra", "s1");
t("the run holds the lock", (await take("ra", "s1")) === "held");
const good = await check(as("ra"), "s1", `?main=${MAIN.slice(0, 12)}`);
t("valid ownership passes", good.ok && good.checks.every((c) => c.ok === true) && good.repo === "sam/app" && good.task === "BB-1");
t("and says until when its hold lasts", !!good.hold && Date.parse(good.hold.until) - Date.parse(good.hold.since) === MERGE_LOCK_MAX_MS);
t("and that it checks, it doesn't fence", good.advisory === MERGE_CHECK_ADVISORY && /not a fence/.test(good.advisory) && /cooperative/.test(good.advisory));
t("main is read from GitHub once", githubReads === 1);
t("a passing check says to land now and release (COPL-307)", good.next.startsWith("Land it now") && good.next.includes("action: release"));

/* main moved on since the run checked. */
const moved = await check(as("ra"), "s1", "?main=0000000");
t("an outdated main fails", !moved.ok && named(moved, "main").ok === false && /moved on to a1b2c3d/.test(named(moved, "main").says));
t("and next says don't merge, with what the failed check asks", moved.next.startsWith("Don't merge.") && moved.next.includes("bring it in, re-check"));
t("a main that isn't a commit is refused", await getMergeCheck(new Request("https://x.test/?main=HEAD"), env, as("ra"), "s1", head).then(() => false, (e: { status?: number }) => e.status === 400));
const noMain = await check(as("ra"), "s1");
t("without main, main is not checked and doesn't fail", noMain.ok && named(noMain, "main").ok === null);

/* review_first set by a person after the run took the lock. */
db.prepare(`UPDATE tasks SET review_first = 1 WHERE id = 's1'`).run();
const readsBefore = githubReads;
const review = await check(as("ra"), "s1", `?main=${MAIN}`);
t("a changed review requirement fails", !review.ok && named(review, "review_first").ok === false);
t("and main isn't read once an earlier check failed", named(review, "main").ok === null && githubReads === readsBefore);
db.prepare(`UPDATE tasks SET review_first = 0 WHERE id = 's1'`).run();

/* Another task waiting doesn't pass. */
await claim("rb", "s2");
t("another task queues", (await take("rb", "s2")) === "queued 1");
const queued = await check(as("rb"), "s2");
t("a queued task fails the lock", !queued.ok && named(queued, "lock").ok === false && /queued/.test(named(queued, "lock").says) && named(queued, "claim").ok === true);
t("a queued supervised run is told to hand off, not to wait (COPL-307)", named(queued, "lock").says.includes("finish_run { status: completed, handoff: true }") && queued.next.includes("Write a handoff on BB-2"));

/* The hold expires past the ceiling: the run that held it can't pass on that hold, and taking again queues it behind the waiting task. */
db.prepare(`UPDATE merge_turns SET held_since = ? WHERE task_id = 's1'`).run(new Date(Date.now() - MERGE_LOCK_MAX_MS - 60_000).toISOString());
const expired = await check(as("ra"), "s1");
t("an expired hold fails", !expired.ok && named(expired, "lock").ok === false && /expired/.test(named(expired, "lock").says) && !expired.hold);
t("taking again with someone waiting queues it", (await take("ra", "s1")) === "queued 2");
t("so it still fails", !(await check(as("ra"), "s1")).ok);
db.exec(`DELETE FROM merge_turns`);

/* A run replaced: its claim lapsed, a new run of the task claimed it and took the lock. */
t("the run holds again", (await take("ra", "s1")) === "held");
killRun("ra");
await claim("rc", "s1");
t("the new run takes the hold over", (await take("rc", "s1")) === "held");
const stale = await check(as("ra"), "s1", `?main=${MAIN}`);
t("the replaced run fails", !stale.ok && named(stale, "claim").ok === false && named(stale, "lock").ok === false);
t("the new run passes", (await check(as("rc"), "s1", `?main=${MAIN}`)).ok);

/* A lane checks by its story; review_first on one of its open tasks holds it. */
/* BB-1 merged and let go first: one lock per repo. */
db.exec(`DELETE FROM merge_turns`);
await claim("rd", "st");
t("the lane takes the lock by its story", (await take("rd", "st")) === "held");
t("and passes", (await check(as("rd"), "st")).ok);
db.prepare(`UPDATE tasks SET review_first = 1 WHERE id = 'k1'`).run();
const held = await check(as("rd"), "st");
t("review_first on one of its tasks fails the story", !held.ok && /BB-4/.test(named(held, "review_first").says));
db.prepare(`UPDATE tasks SET review_first = 0 WHERE id = 'k1'`).run();

/* A plain git remote: main isn't checked, git refuses a push that isn't a fast-forward. */
startRun("rg");
await claim("rg", "g1");
t("a task on a plain remote holds its lock", (await take("rg", "g1")) === "held");
const plain = await check(as("rg"), "g1", `?main=${MAIN}`);
t("on a plain remote main is not checked", plain.ok && named(plain, "main").ok === null && /plain git remote/.test(named(plain, "main").says));

/* Someone with no run: it reads, and fails. */
const outsider = await check(reader, "s1");
t("a reader without the run fails the claim and the lock", !outsider.ok && named(outsider, "claim").ok === false && named(outsider, "lock").ok === false);

/* Through /mcp, as a client calls it, with a write run and a read-only token. */
const mcpApi = (viewer: Viewer): ApiCall => async <T>(method: string, path: string, b?: unknown): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    let res: Response | null = null;
    let m: RegExpExecArray | null;
    if (method === "GET" && (m = /^\/api\/boards\/([^/?]+)$/.exec(path))) res = await getBoard(env, viewer, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/?]+)$/.exec(path))) res = await getTask(env, viewer, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/]+)\/merge-check(\?.*)?$/.exec(path))) res = await getMergeCheck(new Request(`https://x.test${path}`), env, viewer, m[1], head);
    else if (method === "POST" && (m = /^\/api\/tasks\/([^/]+)\/merge-lock$/.exec(path))) res = await asAccess(viewer.access!, () => postMergeLock(body(b ?? {}), env, viewer, m![1], new Changes()));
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
    result: { tools?: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>; content?: Array<{ text: string }>; isError?: boolean; serverInfo?: unknown };
  };
};
const tool = async (viewer: Viewer, args: object) => {
  const out = await rpc(viewer, "tools/call", { name: "merge_lock", arguments: args });
  return { error: out.result.isError === true, text: out.result.content?.[0].text ?? "" };
};
t("initialize answers", !!(await rpc(as("rc"), "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } })).result.serverInfo);
const listed = (await rpc(as("rc"), "tools/list")).result.tools?.find((x) => x.name === "merge_lock");
t("tools/list has merge_lock with check and main", !!listed && "main" in listed.inputSchema.properties && JSON.stringify(listed.inputSchema.properties.action).includes("check"));
/* The story merged and let go; BB-1's run takes the lock again. */
db.exec(`DELETE FROM merge_turns WHERE repo = 'sam/app'`);
t("merge_lock take holds through /mcp", !(await tool(as("rc"), { task: "BB-1" })).error && (await check(as("rc"), "s1")).ok);
const byTool = await tool(as("rc"), { task: "BB-1", action: "check", main: MAIN.slice(0, 7) });
t("merge_lock check passes for the holding run", !byTool.error && (JSON.parse(byTool.text) as MergeCheck).ok);
const staleTool = await tool(as("ra"), { task: "BB-1", action: "check" });
t("and fails for a replaced one", !staleTool.error && !(JSON.parse(staleTool.text) as MergeCheck).ok);
t("main with take is refused", (await tool(as("rc"), { task: "BB-1", main: MAIN })).error);
const readOnly = await tool(reader, { task: "BB-1", action: "check" });
t("a read-only token may check, and fails it", !readOnly.error && !(JSON.parse(readOnly.text) as MergeCheck).ok);
t("but may not take", (await tool(reader, { task: "BB-1" })).error);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} pre-merge checks passed`);
if (failed) process.exit(1);
