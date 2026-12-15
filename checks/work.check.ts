/* ============================================================================
   A claim returns the rules for the kind of work it is (COPL-305).
   ----------------------------------------------------------------------------
   Run: npm run check. workRole (src/worker/work.ts) against WORK_ROLES, the
   table the daemon's role_of is tested against too; then POST
   /api/tasks/:id/claim for real (checks/worker.ts), on a board with a
   GitHub repo, one with a plain git remote and one without code: a lone
   task, a story, its task, an epic, a task with children and a milestone,
   from a supervised run and a chat session.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";

const { postClaim } = await import("../src/worker/routes/runs.ts");
const { Changes } = await import("../src/worker/live.ts");
const { asAccess } = await import("../src/worker/tokens.ts");
const { workRole, WORK_ROLES } = await import("../src/worker/work.ts");
const { getTask } = await import("../src/worker/routes/tasks.ts");
const { getBoard, getBoards } = await import("../src/worker/routes/boards.ts");
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");
type Work = import("../src/worker/work.ts").Work;

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

for (const [level, hasChildren, repo, inMyStory, role] of WORK_ROLES) {
  t(`a ${level}${hasChildren ? " with children" : ""} on ${repo ?? "no code"}${inMyStory ? " in my story" : ""} is ${role ?? "nothing"}`, workRole({ level, hasChildren, repo, inMyStory }) === role);
}

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam'), ('b2', 'G', 'GG', 'sam'), ('b3', 'N', 'NN', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES
    ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor'), ('b2', 'sam', 'owner'), ('b2', 'dev', 'editor'), ('b3', 'sam', 'owner'), ('b3', 'dev', 'editor');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/b', 'sam', '2026-12-15T00:00:00Z');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at, kind, remote) VALUES ('r2', 'b2', 'git.x.test/sam/g', 'sam', '2026-12-15T00:00:00Z', 'git', 'https://git.x.test/sam/g.git');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done'),
    ('todo2', 'b2', 'todo', 0, 'todo'), ('doing2', 'b2', 'doing', 1, 'active'),
    ('todo3', 'b3', 'todo', 0, 'todo'), ('doing3', 'b3', 'doing', 1, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, parent_id, review_first, created_by) VALUES
    ('loose', 'b1', 1, 'alone', 'todo', 0, 'task', NULL, 0, 'sam'),
    ('story', 'b1', 2, 'the lane', 'todo', 1, 'story', NULL, 0, 'sam'),
    ('a', 'b1', 3, 'first', 'todo', 2, 'task', 'story', 0, 'sam'),
    ('b', 'b1', 4, 'second', 'todo', 3, 'task', 'story', 1, 'sam'),
    ('epic', 'b1', 5, 'an epic', 'todo', 4, 'epic', NULL, 0, 'sam'),
    ('big', 'b1', 6, 'has children', 'todo', 5, 'task', NULL, 0, 'sam'),
    ('kid', 'b1', 7, 'a child', 'todo', 6, 'task', 'big', 0, 'sam'),
    ('mile', 'b1', 8, 'a checkpoint', 'todo', 7, 'milestone', NULL, 0, 'sam'),
    ('theirs', 'b1', 9, 'sam''s story', 'todo', 8, 'story', NULL, 0, 'sam'),
    ('x', 'b1', 10, 'in sam''s story', 'todo', 9, 'task', 'theirs', 0, 'sam'),
    ('reviewed', 'b1', 11, 'for a person', 'todo', 10, 'task', NULL, 1, 'sam'),
    ('g', 'b2', 1, 'plain remote', 'todo2', 0, 'task', NULL, 0, 'sam'),
    ('gs', 'b2', 2, 'plain story', 'todo2', 1, 'story', NULL, 0, 'sam'),
    ('n', 'b3', 1, 'no code', 'todo3', 0, 'task', NULL, 0, 'sam'),
    ('ns', 'b3', 2, 'no code story', 'todo3', 1, 'story', NULL, 0, 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES
    ('loose', 'dev'), ('story', 'dev'), ('a', 'dev'), ('b', 'dev'), ('epic', 'dev'), ('big', 'dev'), ('mile', 'dev'),
    ('theirs', 'sam'), ('x', 'dev'), ('reviewed', 'dev'), ('g', 'dev'), ('gs', 'dev'), ('n', 'dev'), ('ns', 'dev');
  INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES ('r', 'dev', 'tk', 'rh', 'claude-code');
`);
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postClaim>[0];
const sam: Viewer["user"] = { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const as = (runId: string | undefined): Viewer => ({
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam, grants: [], workFrom: "members", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", ...(runId ? { runId } : {}) } satisfies ApiAccess,
});
/** What a claim returned as work, or undefined. */
const work = async (task: string, runId: string | null = "r"): Promise<Work | undefined> => {
  const viewer = as(runId ?? undefined);
  const res = await asAccess(viewer.access!, () => postClaim(env, viewer, task, new Changes()));
  return ((await res.json()) as { work?: Work }).work;
};

const lone = await work("loose");
t("a lone task on GitHub is a worker's, through a PR", lone?.role === "worker" && lone.integrate === "pr");
t("its rules name it, the merge lock, the check, the PR closing it", !!lone && ["BB-1", "merge_lock { task: BB-1 }", "action: check", "Fixes BB-1", "gh pr merge"].every((s) => lone.rules.includes(s)));
t("they say review_first is off and what then", !!lone?.rules.includes("review_first is off"));
t("a supervised run is told to hand off when queued, and that its turn is its run", !!lone?.rules.includes("finish_run { status: completed, handoff: true }") && !!lone.rules.includes("Your run ends when your turn does"));
t(
  "the checks run once, after the fetch, whether main moved or not, and not again in the main-moved branch",
  !!lone && lone.rules.includes("Then run the full checks, whether main moved or not: this is their one run, on the work as it lands. Commits before it need none") && !lone.rules.includes("rerun the checks"),
);
t("a lone task gets no handoff format", !lone?.rules.includes("## Handoff"));

const story = await work("story");
t("a story is a lane, through one PR", story?.role === "lane" && story.integrate === "pr");
t("its rules have the story's branch, the one PR closing every task, the merge commit, the handoff", !!story && ["bb-2-short-title", "fixes BB-2", "--merge", "## Handoff", "list_tasks { parent: BB-2 }", "publish_plan { parent: BB-2, tasks }"].every((s) => story.rules.includes(s)));
t("a lane runs the checks once for the story, not per task", !!story?.rules.includes("with no full checks per task: they run once, for the story, before its PR") && story.rules.split("run the full checks").length === 2);
t("a story with a review_first task says a person merges its PR", !!story?.rules.includes("review_first is set on this story's work"));

const taskOf = await work("a");
t("a task of my story is the lane's", taskOf?.role === "lane_task" && !!taskOf.rules.includes("story BB-2") && !!taskOf.rules.includes("opens no PR of its own"));
const theirs = await work("x");
t("a lane's task runs no full checks of its own", !!taskOf?.rules.includes("with no full checks of its own: they run once, for the story"));
t("a task of a story that isn't mine is a lone worker's, as the daemon runs it", theirs?.role === "worker");
const epic = await work("epic");
t("an epic is led, not coded, with no word of a turn to move work back", epic?.role === "lead" && !!epic.rules.includes("planned, not coded") && !epic.rules.includes("Your run ends"));
t("and plans in one publish_plan", !!epic?.rules.includes("publish_plan { parent: BB-5 }"));
t("so is a task with children", (await work("big"))?.role === "lead");
t("a milestone gets no rules", (await work("mile")) === undefined);
const reviewed = await work("reviewed");
t("a review_first task is told to stop at its PR for a person", !!reviewed?.rules.includes("review_first is set: a person merges its PR"));

const plain = await work("g");
t("a task on a plain git remote lands by fast-forward and is moved to done", plain?.role === "worker" && plain.integrate === "fast_forward" && !!plain.rules.includes("git push origin HEAD:main") && !plain.rules.includes("gh pr"));
const plainStory = await work("gs");
t("a fast-forward landing runs the checks in the finishing steps only, once", !!plain && plain.rules.split("run the full checks").length === 2 && !plain.rules.includes("Run the checks."));
t("a story there lands each task on main", plainStory?.role === "lane" && plainStory.integrate === "fast_forward" && !plainStory.rules.includes("gh pr create"));

t("a task on a board without code gets no rules", (await work("n")) === undefined);
t("nor does a story there", (await work("ns")) === undefined);

db.exec(`UPDATE tasks SET stage_id = 'todo' WHERE id = 'loose'; DELETE FROM task_claims WHERE task_id = 'loose';`);
const chat = await work("loose", null);
t("a chat session gets the same rules", chat?.role === "worker" && !!chat.rules.includes("Fixes BB-1"));
t("told to tell the person when queued, not to hand off, with no word of its turn", !!chat?.rules.includes("tell the person") && !chat.rules.includes("finish_run") && !chat.rules.includes("Your run ends"));

/* The MCP, the way a client calls it: initialize, tools/list, then claim_task, with a write token and a read-only one. */
const api = (viewer: Viewer): ApiCall => async <T>(method: string, path: string): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    let res: Response | null = null;
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/api/boards") res = await getBoards(env, viewer);
    else if (method === "GET" && (m = /^\/api\/boards\/([^/?]+)$/.exec(path))) res = await getBoard(env, viewer, m[1]);
    else if (method === "GET" && (m = /^\/api\/tasks\/([^/?]+)$/.exec(path))) res = await getTask(env, viewer, m[1]);
    else if (method === "POST" && (m = /^\/api\/tasks\/([^/]+)\/claim$/.exec(path))) res = await asAccess(viewer.access!, () => postClaim(env, viewer, m![1], new Changes()));
    if (!res) throw new Error(`no route ${method} ${path}`);
    return (await res.json()) as T;
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const rpc = async (viewer: Viewer, method: string, params: unknown = {}) => {
  const request = new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await (await handleMcp(request, viewer, api(viewer), async () => {}, "https://x.test")).json()) as { result: Record<string, unknown> };
};
const chatWrite = as(undefined);
const chatRead: Viewer = { ...chatWrite, access: { ...chatWrite.access!, scope: "read" } };
t("initialize answers", !!(await rpc(chatWrite, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } })).result.serverInfo);
const listed = (await rpc(chatWrite, "tools/list")).result.tools as Array<{ name: string; description: string }>;
t("tools/list describes the rules claim_task returns", !!listed.find((x) => x.name === "claim_task")?.description.includes("work { role, integrate } and rules"));
db.exec(`DELETE FROM task_claims WHERE task_id IN ('g', 'n');`);
const called = (await rpc(chatWrite, "tools/call", { name: "claim_task", arguments: { task: "GG-1" } })).result as { content: Array<{ text: string }>; isError?: boolean };
const out = JSON.parse(called.content[0].text) as { claimed: { key: string }; work?: { role: string; integrate: string }; rules?: string };
t("claim_task returns the claim with its work and rules", !called.isError && out.claimed.key === "GG-1" && out.work?.role === "worker" && out.work.integrate === "fast_forward" && !!out.rules?.includes("git push origin HEAD:main"));
const readOnly = (await rpc(chatRead, "tools/call", { name: "claim_task", arguments: { task: "GG-1" } })).result as { isError?: boolean };
t("a read-only connection is refused", readOnly.isError === true);
const none = (await rpc(chatWrite, "tools/call", { name: "claim_task", arguments: { task: "NN-1" } })).result as { content: Array<{ text: string }> };
t("a task on a board without code returns no rules", !("rules" in JSON.parse(none.content[0].text)));

/* The guide is a small core (COPL-308): the rules above come with the claim, not from it. */
const guideOf = async (viewer: Viewer) => {
  const r = (await rpc(viewer, "tools/call", { name: "guide", arguments: {} })).result as { content: Array<{ text: string }>; isError?: boolean };
  return r.isError ? "" : r.content[0].text;
};
const guideText = await guideOf(chatWrite);
t(
  `the guide answers with its core and the boards, and no code procedure (${guideText.length} characters)`,
  guideText.includes("## Working here") && guideText.includes("returns the rules") && guideText.includes("(GitHub)") && !guideText.includes("merge_lock") && !guideText.includes("## Concepts"),
);
t("a read-only connection reads the same guide, told it is read-only", (await guideOf(chatRead)).includes("**read-only** access"));
const instructions = String((await rpc(chatWrite, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } })).result.instructions);
t("the instructions carry the trust order and the comment rules", instructions.includes("Whom to trust") && instructions.includes("two or three lines"));

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} work checks passed`);
if (failed) process.exit(1);
