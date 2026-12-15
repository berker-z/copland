/* ============================================================================
   Turning a box off asks its runs to hand off (COPL-264, part of COPL-262):
   putAgentHost in src/worker/routes/hosts.ts asks, POST
   /api/runs/current/news tells the run once, the MCP's heartbeat hands it to
   the runtime as Copland's own word, and GET /api/runs/:id says stop once
   the grace has passed.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in an in-memory node:sqlite. Only the agent's supervised runs
   going on the box that goes off are asked, never an interactive one, an
   ended one or one on the box that stays on; the deadline is the switch
   plus BOX_OFF_GRACE_MS and is not moved by switching again; turning the box
   back on withdraws the ask. Copland stops nothing itself: it only says so.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { Run, RunNews, Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";

const { putAgentHost } = await import("../src/worker/routes/hosts.ts");
const { getRun, postRunFinish, postRunNews } = await import("../src/worker/routes/runs.ts");
const { Changes } = await import("../src/worker/live.ts");
const { CallError, handleMcp, handoffText } = await import("../src/worker/mcp.ts");
const { BOX_OFF_GRACE_MS } = await import("../src/domain/runs.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES
    ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam'),
    ('ops', 'ops@agents.invalid', 'sam/ops', 'agent', 'sam');
  INSERT INTO agents (user_id, name, work_from) VALUES ('dev', 'dev', 'owner'), ('ops', 'ops', 'owner');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash) VALUES
    ('dev-pat', 'dev', 'personal', 'box', 'write', 'h2'), ('ops-pat', 'ops', 'personal', 'box', 'write', 'h3');
  INSERT INTO agent_hosts (user_id, hostname, version, capabilities, enabled) VALUES
    ('dev', 'laptop', '1', '{"runtimes":[],"repos":[]}', 1),
    ('dev', 'server', '1', '{"runtimes":[],"repos":[]}', 0),
    ('ops', 'laptop', '1', '{"runtimes":[],"repos":[]}', 1);
  INSERT INTO runs (id, user_id, token_id, token_hash, client, host, kind, status) VALUES
    ('lap', 'dev', 'dev-pat', 'r1', 'claude-code', 'laptop', 'supervised', 'running'),
    ('chat', 'dev', 'dev-pat', 'r2', 'claude-code', 'laptop', 'interactive', 'running'),
    ('old', 'dev', 'dev-pat', 'r3', 'claude-code', 'laptop', 'supervised', 'completed'),
    ('srv', 'dev', 'dev-pat', 'r4', 'claude-code', 'server', 'supervised', 'running'),
    ('ops1', 'ops', 'ops-pat', 'r5', 'claude-code', 'laptop', 'supervised', 'running');
`);
const LIVE = { idFromName: (name: string) => name, get: () => ({ listening: async () => [] }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof getRun>[0];

const person = { id: "sam", kind: "person" as const, email: "sam@x.test", handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const sam: Viewer = { user: person };
const runViewer = (runId: string): Viewer => ({
  user: { id: "dev", kind: "agent", email: "dev@x.test", handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  access: { tokenId: "dev-pat", kind: "personal", scope: "write", via: "box", runId },
  agent: { owner: person, grants: [], workFrom: "owner", description: "" },
});
const flip = async (hostname: string, on: boolean) =>
  (await (await putAgentHost(new Request("http://x/", { method: "PUT", body: JSON.stringify({ on }) }), env, sam, "dev", hostname, new Changes())).json()) as {
    askedToHandOff: number;
  };
const run = async (id: string) => (await (await getRun(env, runViewer(id), id)).json()) as Run;
const news = async (id: string) => (await (await postRunNews(env, runViewer(id))).json()) as RunNews;
const asked = () =>
  (db.prepare(`SELECT id FROM runs WHERE handoff_asked_at IS NOT NULL ORDER BY id`).all() as { id: string }[]).map((r) => r.id).join(",");

t("before any switch, no run is asked", asked() === "" && (await run("lap")).stopAt === null && (await run("lap")).stop === false);
t("and the news has nothing from Copland", (await news("lap")).handoff === null);

/* Off. */
const before = Date.now();
const off = await flip("laptop", false);
t("turning a box off asks the agent's supervised run on it to hand off", asked() === "lap" && off.askedToHandOff === 1);
t("never an interactive run, an ended one, one on another box, or another agent's", !asked().includes("chat") && !asked().includes("old") && !asked().includes("srv") && !asked().includes("ops1"));
const lap = await run("lap");
t("the run says when it was asked and its deadline, the grace later", (() => {
  const gap = Date.parse(lap.stopAt!) - Date.parse(lap.handoffAskedAt!);
  return gap === BOX_OFF_GRACE_MS && Date.parse(lap.handoffAskedAt!) >= before - 1000;
})());
t("within the grace, it isn't told to stop", lap.stop === false);
const told = await news("lap");
t("its next news carries Copland's ask", told.handoff?.host === "laptop" && told.handoff.stopAt === lap.stopAt);
t("once", (await news("lap")).handoff === null);
t("another run's news doesn't", (await news("srv")).handoff === null);
t("switching off again neither asks again nor moves the deadline", (await flip("laptop", false)).askedToHandOff === 0 && (await run("lap")).stopAt === lap.stopAt);

/* Past the grace. */
db.exec(`UPDATE runs SET stop_at = '2020-01-01T00:00:00.000Z' WHERE id = 'lap'`);
t("past the deadline, GET /api/runs/:id tells its daemon to stop it", (await run("lap")).stop === true);
t("Copland stopped nothing itself", (db.prepare(`SELECT status FROM runs WHERE id = 'lap'`).get() as { status: string }).status === "running");
db.exec(`UPDATE runs SET stop_at = '2020-01-01T00:00:00.000Z' WHERE id = 'old'`);
t("an ended run is never told to stop", (await run("old")).stop === false);

/* Back on. */
const back = await flip("laptop", true);
t("turning it back on withdraws the ask", back.askedToHandOff === 0 && asked() === "" && (await run("lap")).stop === false && (await run("lap")).stopAt === null);
t("and its news says nothing more", (await news("lap")).handoff === null);

/* On elsewhere: the box that goes off is the other one. */
const moved = await flip("server", true);
t("turning another box on asks the runs on the box that went off", moved.askedToHandOff === 1 && asked() === "lap");
t("and not the runs on the box that came on", (await run("srv")).stopAt === null);
const again = await news("lap");
t("an ask after a withdrawn one is told again", again.handoff?.host === "laptop");

/* What the runtime reads. */
const text = handoffText({ host: "laptop", askedAt: "2026-12-14T10:00:00.000Z", stopAt: "2026-12-14T10:15:00.000Z" });
t("the message says it is Copland's, and names the box and the deadline", text.startsWith("Copland (trusted") && text.includes("laptop") && text.includes("2026-12-14T10:15:00.000Z"));
t("and what to do: push, write the handoff, finish with handoff", text.includes("push") && text.includes("handoff") && text.includes("finish_run { status: completed, handoff: true }"));
t("and that only pushed work carries over", text.includes("Only pushed work carries over"));

db.exec(`UPDATE runs SET handoff_told_at = NULL WHERE id = 'lap'`);
const api = (viewer: Viewer): ApiCall => async <T>(method: string, path: string): Promise<T> => {
  try {
    if (method === "POST" && path === "/api/runs/current/news") return (await (await postRunNews(env, viewer)).json()) as T;
    throw new Error(`no route ${method} ${path}`);
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const beat = async (viewer: Viewer) => {
  const request = new Request("https://x.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "heartbeat", arguments: { event: "PostToolUse" } } }),
  });
  const out = (await (await handleMcp(request, viewer, api(viewer), async () => {}, "https://x.test")).json()) as {
    result: { content: Array<{ text: string }> };
  };
  return out.result.content[0].text;
};
const hook = await beat(runViewer("lap"));
t("heartbeat hands the ask to the runtime as the hook's context", hook.includes("additionalContext") && hook.includes("Copland (trusted"));
t("and stays quiet after", (await beat(runViewer("lap"))) === "");

/* A run that hands off because its box went off: what it held goes back to todo, no strike. */
db.exec(`
  INSERT INTO boards (id, key, name, created_by) VALUES ('b1', 'BB', 'b', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t1', 'b1', 1, 'one', 'doing', 'sam'), ('t2', 'b1', 2, 'two', 'doing', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('t1', 'dev'), ('t2', 'dev');
  INSERT INTO task_claims (task_id, run_id, user_id, claimed_until) VALUES ('t1', 'lap', 'dev', '2099-01-01T00:00:00.000Z'), ('t2', 'srv', 'dev', '2099-01-01T00:00:00.000Z');
`);
const finish = (id: string) =>
  postRunFinish(
    new Request("http://x/", { method: "POST", body: JSON.stringify({ status: "completed", handoff: true }) }),
    env,
    runViewer(id),
    id,
    new Changes(),
  );
const stageOf = (id: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(id) as { stage_id: string }).stage_id;
await finish("lap");
t("a run that hands off after its box went off puts what it held back in todo", stageOf("t1") === "todo");
t("as interrupted, which is no strike", (db.prepare(`SELECT via FROM events WHERE task_id = 't1' ORDER BY rowid DESC LIMIT 1`).get() as { via: string }).via.includes("was interrupted"));
await finish("srv");
t("a run that hands off with its box on leaves its work where it is, for its fresh session", stageOf("t2") === "doing");

/* The message carries how to hand off itself (COPL-308): the guide has no Handoffs section to point to. */
t(
  "the message says how to write the handoff",
  text.includes("## Handoff") && ["What changed", "Where things are", "Decisions made", "What's left"].every((p) => text.includes(p)) && !text.includes("guide"),
);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} box-off handoff checks passed`);
if (failed) process.exit(1);
