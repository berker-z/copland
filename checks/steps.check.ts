/* ============================================================================
   What a run is doing, live (COPL-278): POST /api/runs/:id/steps and
   GET /api/tasks/:id/run in src/worker/routes/runs.ts, the steps on
   GET /api/runs/:id and GET /api/wired, the stuck rule, and the MCP's
   heartbeat carrying a step.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in an in-memory node:sqlite: a run keeps its newest 20 steps
   in time order and its newest as its current step, targets cut short and
   on one line, live usage kept; only the run itself reports, only while it
   runs; a step tells only the owner's tabs, on "runs", at most once every
   few seconds; the task's run read goes to the run's principal and its
   owner, nobody else; a run on one step for ten minutes, or a launched run
   with no step five minutes in, is stuck.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Run, TaskRun, Viewer, Wired } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";
import {
  keepSteps,
  NO_STEP_STUCK_MS,
  parseStep,
  runStuck,
  STEP_STUCK_MS,
  STEP_TARGET_MAX,
  STEPS_KEPT,
  stepLine,
  stepTarget,
} from "../src/domain/runs.ts";

const { postRun, postRunSteps, getTaskRun, getRun } = await import("../src/worker/routes/runs.ts");
const { getWired } = await import("../src/worker/routes/wired.ts");
const { Changes } = await import("../src/worker/live.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

/* The rules. */
const NOW = Date.parse("2026-12-14T12:00:00.000Z");
const ago = (ms: number, now = NOW) => new Date(now - ms).toISOString();
t("a target goes on one line and trimmed", stepTarget("  npm run\n  check ") === "npm run check");
t("a long target is cut with an ellipsis, never refused", stepTarget("x".repeat(200))!.length === STEP_TARGET_MAX && stepTarget("x".repeat(200))!.endsWith("…"));
t("a blank target is none", stepTarget("  \n ") === null);
t("a step needs a tool name of plain characters", parseStep({ tool: "bash" }) !== undefined && parseStep({ tool: "rm -rf" }) === undefined && parseStep({}) === undefined);
t("a step with anything else is refused", parseStep({ tool: "edit", output: "secret" }) === undefined);
t("a step with no time is now", parseStep({ tool: "edit" }, "2026-12-14T12:00:00.000Z")?.at === "2026-12-14T12:00:00.000Z");
t("a step from a clock ahead is pulled back to now", parseStep({ tool: "edit", at: "2027-01-01T00:00:00Z" }, "2026-12-14T12:00:00.000Z")?.at === "2026-12-14T12:00:00.000Z");
t("a step at a time that isn't one is refused", parseStep({ tool: "edit", at: "soon" }) === undefined);
const many = Array.from({ length: 25 }, (_, i) => ({ tool: "edit", target: `f${i}`, at: ago((25 - i) * 1000) }));
const kept = keepSteps([], many);
t(`the newest ${STEPS_KEPT} are kept, oldest first`, kept.length === STEPS_KEPT && kept[0].target === "f5" && kept.at(-1)!.target === "f24");
t("the same step sent twice is kept once", keepSteps(kept, [kept.at(-1)!]).length === STEPS_KEPT && keepSteps([], [many[0], many[0]]).length === 1);
t("a step that arrives late goes in its place by time", keepSteps([many[1], many[3]], [many[2]]).map((s) => s.target).join() === "f1,f2,f3");
t("a step reads as the tool and its target", stepLine({ tool: "edit", target: "src/x.ts" }) === "edit src/x.ts" && stepLine({ tool: "bash", target: null }) === "bash");
const running = { status: "running" as const, kind: "supervised" as const, startedAt: ago(60 * 60_000), stepsReported: true };
t("on one step for ten minutes is stuck", runStuck({ ...running, stepAt: ago(STEP_STUCK_MS + 1000) }, NOW));
t("a step a minute ago is not", !runStuck({ ...running, stepAt: ago(60_000) }, NOW));
t("a launched run with no step five minutes in is stuck", runStuck({ ...running, startedAt: ago(NO_STEP_STUCK_MS + 1000), stepAt: null }, NOW));
t("one just started is not", !runStuck({ ...running, startedAt: ago(60_000), stepAt: null }, NOW));
t("a chat session that never reports a step is not", !runStuck({ ...running, kind: "interactive", stepAt: null }, NOW));
t("a launched run whose launcher can't report steps is not stuck for having none (COPL-312)", !runStuck({ ...running, stepsReported: false, stepAt: null }, NOW));
t("but on one step too long it still is", runStuck({ ...running, stepsReported: false, stepAt: ago(STEP_STUCK_MS + 1000) }, NOW));
t("an ended run is never stuck", !runStuck({ ...running, status: "completed", stepAt: ago(STEP_STUCK_MS * 3) }, NOW));

/* The routes. */
const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('kim', 'kim@x.test', 'kim');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk-dev', 'dev', 'personal', 'box', 'write', 'h-dev', 'claude-code');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk-sam', 'sam', 'personal', 'cli', 'write', 'h-sam', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'kim', 'editor'), ('b1', 'dev', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('s1', 'b1', 'doing', 0, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t1', 'b1', 1, 'one', 's1', 'sam'), ('t2', 'b1', 2, 'two', 's1', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('t1', 'dev');
  INSERT INTO runs (id, user_id, token_id, token_hash, client, host, started_at, last_seen_at) VALUES
    ('r1', 'dev', 'tk-dev', 'rh1', 'claude-code', 'wired', '${ago(60_000, Date.now())}', '${ago(0, Date.now())}'),
    ('r2', 'dev', 'tk-dev', 'rh2', 'claude-code', NULL, '${ago(60_000, Date.now())}', '${ago(0, Date.now())}');
  INSERT INTO task_claims (task_id, run_id, user_id, claimed_until) VALUES ('t1', 'r1', 'dev', '2099-01-01T00:00:00.000Z');
`);
const LIVE = { idFromName: (name: string) => name, get: () => ({ listening: async () => [] }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postRunSteps>[1];
const user = (id: string, ownerId: string | null = null): Viewer["user"] => ({
  id,
  kind: ownerId ? "agent" : "person",
  email: ownerId ? null : `${id}@x.test`,
  handle: ownerId ? `${ownerId}/${id}` : id,
  avatar: null,
  isAdmin: false,
  ownerId,
});
const access = (extra: Partial<ApiAccess> = {}): ApiAccess => ({ tokenId: "tk-dev", kind: "personal", scope: "write", via: "Claude Code", ...extra });
const agentOf = { owner: user("sam"), grants: [], workFrom: "owner" as const, description: "" };
const run = (runId: string): Viewer => ({ user: user("dev", "sam"), access: access({ runId }), agent: agentOf });
const sam: Viewer = { user: user("sam") };
const kim: Viewer = { user: user("kim") };

const send = async (viewer: Viewer, id: string, body: unknown) => {
  const changes = new Changes();
  try {
    const res = await postRunSteps(new Request("http://x/api/runs/x/steps", { method: "POST", body: JSON.stringify(body) }), env, viewer, id, changes);
    return { status: res.status, run: (await res.json()) as Run, told: changes.events(null) };
  } catch (error) {
    return { status: (error as { status?: number }).status ?? 500, run: null, told: changes.events(null) };
  }
};
const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.42, turns: 3 };

const first = await send(run("r1"), "r1", { steps: [{ tool: "Edit", target: "src/x.ts" }], usage });
t("a run reports a step: it is its current step and its first kept", first.status === 200 && first.run?.step?.tool === "Edit" && first.run.step.target === "src/x.ts" && first.run.steps.length === 1);
t("its live usage is kept", first.run?.liveUsage?.costUsd === 0.42 && first.run.liveUsage.turns === 3);
t("it tells only the owner's tabs, on runs, and no board", [...first.told.keys()].join() === "sam" && first.told.get("sam")![0].topics.join() === "runs" && !("board" in first.told.get("sam")![0]));
const second = await send(run("r1"), "r1", { steps: [{ tool: "Bash", target: "npm run check" }] });
t("the next step a moment later is kept and current, and tells nobody yet", second.run?.step?.tool === "Bash" && second.run.steps.length === 2 && second.told.size === 0);
t("usage left out keeps what was there", second.run?.liveUsage?.costUsd === 0.42);
db.exec(`UPDATE runs SET steps_told_at = '2000-01-01T00:00:00.000Z' WHERE id = 'r1'`);
t("a few seconds later it tells again", (await send(run("r1"), "r1", { steps: [{ tool: "Read", target: "README.md" }] })).told.size === 1);
t("a bad step is refused and keeps nothing", (await send(run("r1"), "r1", { steps: [{ tool: "Bash", stdout: "x" }] })).status === 400);
t("more than it keeps at once is refused", (await send(run("r1"), "r1", { steps: many.slice(0, STEPS_KEPT + 1) })).status === 400);
t("anything but steps and usage is refused", (await send(run("r1"), "r1", { steps: [], log: "x" })).status === 400);
t("another principal can't report a run's steps", (await send(sam, "r1", { steps: [{ tool: "Edit" }] })).status === 404);
const filled = await send(run("r1"), "r1", { steps: many.slice(5).map((s) => ({ ...s, at: undefined, target: s.target })) });
t(`it keeps at most ${STEPS_KEPT}`, filled.run?.steps.length === STEPS_KEPT);
const read = (await (await getRun(env, run("r1"), "r1")).json()) as Run;
t("GET /api/runs/:id carries the step, the steps and live usage", read.step?.target === "f24" && read.steps.length === STEPS_KEPT && read.liveUsage?.costUsd === 0.42 && read.stuck === false);
/* A launcher that can't report steps says so when it starts the run (COPL-312). */
const samLauncher: Viewer = { user: user("sam"), access: access({ tokenId: "tk-sam" }) };
const start = async (body: unknown) => {
  try {
    const res = await postRun(new Request("http://x/api/runs", { method: "POST", body: JSON.stringify(body) }), env, samLauncher, new Changes());
    return { status: res.status, run: ((await res.json()) as { run: Run }).run };
  } catch (error) {
    return { status: (error as { status?: number }).status ?? 500, run: null };
  }
};
const quiet = await start({ client: "claude-code", steps: false });
const said = await start({ client: "claude-code", steps: true });
const plain = await start({ client: "claude-code" });
t("a run started with steps: false doesn't report steps; true or left out, it does", quiet.status === 201 && quiet.run?.stepsReported === false && said.run?.stepsReported === true && plain.run?.stepsReported === true);
t("steps that aren't true or false are refused", (await start({ steps: "no" })).status === 400);
db.exec(`UPDATE runs SET started_at = '${ago(NO_STEP_STUCK_MS + 60_000, Date.now())}' WHERE id IN ('${quiet.run?.id}', '${plain.run?.id}')`);
const reread = async (id: string) => (await (await getRun(env, { ...samLauncher, access: access({ tokenId: "tk-sam", runId: id }) }, id)).json()) as Run;
t("five minutes in with no step, it isn't stuck; one that reports steps is", (await reread(quiet.run!.id)).stuck === false && (await reread(plain.run!.id)).stuck === true);
db.exec(`UPDATE runs SET status = 'completed' WHERE id = 'r2'`);
t("an ended run's steps are over", (await send(run("r2"), "r2", { steps: [{ tool: "Edit" }] })).status === 409);

/* The task's run, for the modal. */
const taskRun = async (viewer: Viewer, task: string) => ((await (await getTaskRun(env, viewer, task)).json()) as TaskRun).run;
const owned = await taskRun(sam, "t1");
t("the owner sees the run on their agent's task, with its steps", owned?.short === "r1".slice(0, 4) && owned.steps.length === STEPS_KEPT && owned.host === "wired");
t("the run's own principal sees it too", (await taskRun(run("r1"), "t1"))?.steps.length === STEPS_KEPT);
t("someone else on the board sees none", (await taskRun(kim, "t1")) === null);
t("a task no run holds has none", (await taskRun(sam, "t2")) === null);
db.exec(`UPDATE task_claims SET claimed_until = '2000-01-01T00:00:00.000Z' WHERE task_id = 't1'`);
t("a lapsed claim has none", (await taskRun(sam, "t1")) === null);
db.exec(`UPDATE task_claims SET claimed_until = '2099-01-01T00:00:00.000Z' WHERE task_id = 't1'`);

/* /wired. */
const wired = (await (await getWired(env as never, sam)).json()) as Wired;
const live = wired.doing.find((w) => w.id === "t1");
t("/wired's live task carries its run's current step and cost so far", live?.live === true && live.step?.target === "f24" && live.costUsd === 0.42 && live.tokens === 115 && live.stuck === false);
db.exec(`UPDATE runs SET step_at = '${ago(STEP_STUCK_MS + 60_000, Date.now())}' WHERE id = 'r1'`);
t("and says when it looks stuck", ((await (await getWired(env as never, sam)).json()) as Wired).doing.find((w) => w.id === "t1")?.stuck === true && live?.stepsReported === true);
db.exec(`UPDATE runs SET step_tool = NULL, step_at = NULL, no_steps = 1, started_at = '${ago(NO_STEP_STUCK_MS + 60_000, Date.now())}' WHERE id = 'r1'`);
const quietLive = ((await (await getWired(env as never, sam)).json()) as Wired).doing.find((w) => w.id === "t1");
t("a live task whose run can't report steps says so, and isn't stuck for having none", quietLive?.stepsReported === false && quietLive.stuck === false);
db.exec(`UPDATE runs SET step_tool = 'Grep', step_at = '${ago(0, Date.now())}', no_steps = 0 WHERE id = 'r1'`);

/* The MCP's heartbeat with a step. */
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");
const api = (viewer: Viewer): ApiCall => async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    if (method === "GET" && path === "/api/runs/current") return { run: null } as T;
    const m = /^\/api\/runs\/([^/]+)\/steps$/.exec(path);
    if (method === "POST" && m) {
      const res = await postRunSteps(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), env, viewer, m[1], new Changes());
      return (await res.json()) as T;
    }
    throw new Error(`no route ${method} ${path}`);
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const heartbeat = async (viewer: Viewer, args: Record<string, unknown>) => {
  const request = new Request("https://x.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "heartbeat", arguments: args } }),
  });
  const out = (await (await handleMcp(request, viewer, api(viewer), async () => {}, "https://x.test")).json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { text: out.result.content[0].text, error: out.result.isError === true };
};
const current = () => db.prepare(`SELECT step_tool, step_target FROM runs WHERE id = 'r1'`).get() as { step_tool: string; step_target: string };
const beat = await heartbeat(run("r1"), { tool: "Grep", target: "heartbeat src/" });
t("heartbeat with a tool reports the step, and stays empty", !beat.error && beat.text === "" && current().step_tool === "Grep" && current().step_target === "heartbeat src/");
const bad = await heartbeat(run("r1"), { tool: "not a tool" });
t("a step it can't take is dropped without an error", !bad.error && current().step_tool === "Grep");
const ro = await heartbeat({ user: user("dev", "sam"), access: access({ runId: "r1", scope: "read" }), agent: agentOf }, { tool: "Edit" });
t("a read-only connection's heartbeat reports nothing", !ro.error && current().step_tool === "Grep");

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} run step checks passed`);
if (failed) process.exit(1);
