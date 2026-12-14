/* ============================================================================
   Which box runs each agent (COPL-263, part of COPL-262): the owner's switch,
   PUT /api/agents/:id/hosts/:hostname in src/worker/routes/hosts.ts, and
   what it changes: POST /api/runs refuses an agent's run from a box that is
   off (host_off), and the agent reads its switch on GET /api/me and on its
   host report's answer.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in an in-memory node:sqlite, and the MCP's switch_box through
   handleMcp, its calls routed as index.ts routes them (mine(null) included).
   Every box starts off; one on per agent; only the owner switches, never
   the agent itself, never someone else; the agent and the owner hear it.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { AgentHost, Me, Viewer } from "../src/domain/types.ts";
import type { ApiCall } from "../src/worker/mcp.ts";

const { putAgentHost, putOwnHost } = await import("../src/worker/routes/hosts.ts");
const { postRun } = await import("../src/worker/routes/runs.ts");
const { getMe } = await import("../src/worker/routes/personal.ts");
const { personalViewer } = await import("../src/worker/access.ts");
const { Changes } = await import("../src/worker/live.ts");
const { CallError, handleMcp } = await import("../src/worker/mcp.ts");
const { requireWriteScope } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('kim', 'kim@x.test', 'kim');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES
    ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam'),
    ('ops', 'ops@agents.invalid', 'sam/ops', 'agent', 'sam');
  INSERT INTO agents (user_id, name, work_from) VALUES ('dev', 'dev', 'owner'), ('ops', 'ops', 'owner');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash) VALUES
    ('sam-pat', 'sam', 'personal', 'laptop', 'write', 'h1'),
    ('sam-ro', 'sam', 'personal', 'ro', 'read', 'h4'),
    ('dev-pat', 'dev', 'personal', 'box', 'write', 'h2'),
    ('ops-pat', 'ops', 'personal', 'box', 'write', 'h3');
  INSERT INTO boards (id, key, name, created_by) VALUES ('inbox', 'SAM', 'inbox', 'sam');
  INSERT INTO inboxes (user_id, board_id) VALUES ('sam', 'inbox');
`);
const LIVE = { idFromName: (name: string) => name, get: () => ({ listening: async () => [] }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof putOwnHost>[1];

const user = (id: string, kind: "person" | "agent" = "person", ownerId: string | null = null) => ({
  id,
  kind,
  email: `${id}@x.test`,
  handle: ownerId ? `${ownerId}/${id}` : id,
  avatar: null,
  isAdmin: false,
  ownerId,
});
const access = (tokenId: string, scope: "read" | "write" = "write") => ({ tokenId, kind: "personal" as const, scope, via: "box" });
const agentViewer = (id: string): Viewer => ({
  user: user(id, "agent", "sam"),
  access: access(`${id}-pat`),
  agent: { owner: user("sam"), grants: [], workFrom: "owner", description: "" },
});
const sam: Viewer = { user: user("sam") };
const kim: Viewer = { user: user("kim") };
const samToken: Viewer = { user: user("sam"), access: access("sam-pat") };
const samReadOnly: Viewer = { user: user("sam"), access: access("sam-ro", "read") };
const dev = agentViewer("dev");
const ops = agentViewer("ops");

type Answer = { status: number; code?: string; message?: string; body?: unknown };
const answer = async (fn: () => Promise<Response>): Promise<Answer> => {
  try {
    const res = await fn();
    return { status: res.status, body: await res.json() };
  } catch (error) {
    const e = error as { status?: number; code?: string; message?: string };
    return { status: e.status ?? 500, code: e.code, message: e.message };
  }
};
const report = (viewer: Viewer, hostname: string) =>
  answer(() =>
    putOwnHost(
      new Request("http://x/api/hosts/self", {
        method: "PUT",
        body: JSON.stringify({ hostname, version: "1.0.0", capabilities: { runtimes: [], repos: [] } }),
      }),
      env,
      viewer,
      new Changes(),
    ),
  );
const flip = (viewer: Viewer, agent: string, hostname: string, on: unknown, changes = new Changes()) =>
  answer(() => putAgentHost(new Request("http://x/", { method: "PUT", body: JSON.stringify({ on }) }), env, viewer, agent, hostname, changes));
const ons = (agent: string) =>
  (db.prepare(`SELECT hostname FROM agent_hosts WHERE user_id = ? AND enabled = 1 ORDER BY hostname`).all(agent) as { hostname: string }[])
    .map((r) => r.hostname)
    .join(",");
const start = (viewer: Viewer, host?: string) =>
  answer(() =>
    postRun(new Request("http://x/api/runs", { method: "POST", body: JSON.stringify({ client: "claude", ...(host ? { host } : {}) }) }), env, viewer, new Changes()),
  );
const me = async (viewer: Viewer, host?: string) =>
  (await (await getMe(env, viewer, new Request("http://x/api/me", { headers: host ? { "x-copland-host": host } : {} }))).json()) as Me;

/* Every box starts off. */
const laptop = await report(dev, "laptop");
await report(dev, "server");
await report(ops, "laptop");
t("a box that reports is off", ons("dev") === "" && (laptop.body as { host: { on: boolean } }).host.on === false);
t("an agent's run from a box that is off is refused, host_off", (await start(dev, "laptop")).code === "host_off");
t("so is one from a launcher that names no box", (await start(dev)).code === "host_off");
t("and from a box that never reported", (await start(dev, "desk")).code === "host_off");
t("a person's own runs know no switch", (await start(samToken)).status === 201);
t("the agent reads its box is off on /api/me", (await me(dev, "laptop")).host?.on === false && (await me(dev, "Laptop")).host?.hostname === "laptop");
t("and /api/me says nothing of a box a request doesn't name", (await me(dev)).host === undefined);

/* The owner turns one on. */
const told = new Changes();
const on = await flip(sam, "dev", "laptop", true, told);
t("the owner turns a box on", on.status === 200 && ons("dev") === "laptop");
t("the answer lists the agent's boxes with which is on", (on.body as { hosts: AgentHost[] }).hosts.map((h) => `${h.hostname}:${h.on}`).sort().join(",") === "laptop:true,server:false");
t("the agent and the owner hear it", (() => {
  const events = told.events(null);
  return events.get("dev")?.[0]?.topics.includes("agents") === true && events.get("sam")?.[0]?.topics.includes("agents") === true;
})());
t("another agent's box of the same name stays off", ons("ops") === "");
t("now the agent's run from it starts", (await start(dev, "laptop")).status === 201);
t("but not from its other box", (await start(dev, "server")).code === "host_off");
t("/api/me says it is on", (await me(dev, "laptop")).host?.on === true && (await me(dev, "server")).host?.on === false);
t("and so does its next report's answer", ((await report(dev, "laptop")).body as { host: { on: boolean } }).host.on === true);
t("reporting again leaves it on", ons("dev") === "laptop");

/* One on per agent. */
t("turning another on turns the first off", (await flip(sam, "dev", "server", true)).status === 200 && ons("dev") === "server");
t("by the agent's handle too, and the hostname in any case", (await flip(sam, "@sam/dev", "LAPTOP", true)).status === 200 && ons("dev") === "laptop");
t("turning it on again changes nothing", (await flip(sam, "dev", "laptop", true)).status === 200 && ons("dev") === "laptop");
t("turning another off leaves the one on", (await flip(sam, "dev", "server", false)).status === 200 && ons("dev") === "laptop");
t("turning it off leaves none on", (await flip(sam, "dev", "laptop", false)).status === 200 && ons("dev") === "");
t("and its runs are refused again", (await start(dev, "laptop")).code === "host_off");

/* Who may. */
t("with the owner's own token too", (await flip(samToken, "dev", "laptop", true)).status === 200 && ons("dev") === "laptop");
t("never the agent itself", (await flip(dev, "dev", "server", true)).status === 403 && ons("dev") === "laptop");
t("nor someone else, who finds no such agent", (await flip(kim, "dev", "server", true)).status === 404 && ons("dev") === "laptop");
t("a box that never reported is not found", (await flip(sam, "dev", "desk", true)).status === 404);
t("nor a hostname that can't be one", (await flip(sam, "dev", "a b", true)).status === 404);
t("on must be a boolean", (await flip(sam, "dev", "server", "yes")).status === 400 && (await flip(sam, "dev", "server", undefined)).status === 400);
t("an agent's own token can't reach it through the route either", (() => {
  try {
    personalViewer(dev, null);
    return false;
  } catch (error) {
    return (error as { status?: number }).status === 403;
  }
})());

/* The switch and a start interleaved (COPL-288). D1 runs one statement at a time, so a start and a
   switch interleave between statements: `before` runs another request's whole write right before the
   first statement matching `at` of the request under test, the way the Worker would serve them. */
const interleaved = (at: RegExp, before: () => Promise<unknown>) => {
  const base = d1(db);
  let fired = false;
  const cut = async () => {
    if (fired) return;
    fired = true;
    await before();
  };
  type S = ReturnType<D1Database["prepare"]> & { sql: string };
  const wrap = (s: S): S =>
    ({
      ...s,
      bind: (...a: unknown[]) => wrap(s.bind(...a) as S),
      run: async () => (at.test(s.sql) && (await cut()), s.run()),
      first: async () => (at.test(s.sql) && (await cut()), s.first()),
    }) as S;
  return {
    DB: {
      prepare: (sql: string) => wrap(base.prepare(sql) as S),
      batch: async (stmts: S[]) => (stmts.some((s) => at.test(s.sql)) && (await cut()), base.batch(stmts)),
    },
    LIVE,
  } as unknown as typeof env;
};
const startIn = (e: typeof env, viewer: Viewer, host: string, extra: Record<string, unknown> = {}) =>
  answer(() =>
    postRun(new Request("http://x/api/runs", { method: "POST", body: JSON.stringify({ client: "claude", host, ...extra }) }), e, viewer, new Changes()),
  );
const runsOf = (agent: string) => (db.prepare(`SELECT count(*) AS n FROM runs WHERE user_id = ?`).get(agent) as { n: number }).n;
const runRow = (id: string) =>
  db.prepare(`SELECT host, handoff_asked_at, stop_at FROM runs WHERE id = ?`).get(id) as { host: string; handoff_asked_at: string | null; stop_at: string | null };

await flip(sam, "dev", "laptop", true);
let before = runsOf("dev");
const offFirst = await startIn(interleaved(/INSERT INTO runs/, () => flip(sam, "dev", "laptop", false)), dev, "laptop");
t("a box switched off just before a start's insert refuses it, host_off", offFirst.code === "host_off");
t("and no run was made", runsOf("dev") === before);

await flip(sam, "dev", "laptop", true);
before = runsOf("dev");
const otherOn = await startIn(interleaved(/INSERT INTO runs/, () => flip(sam, "dev", "server", true)), dev, "laptop");
t("so does another box turned on just before it, which turns this one off", otherOn.code === "host_off" && runsOf("dev") === before && ons("dev") === "server");

await flip(sam, "dev", "laptop", true);
const capped = await startIn(interleaved(/INSERT INTO runs/, () => flip(sam, "dev", "laptop", false)), dev, "laptop", {
  account: "claude-code:aa", account_cap: 5,
});
t("with an account cap and a free slot it is still host_off, not account_full", capped.code === "host_off");
await flip(sam, "dev", "laptop", true);
const one = await startIn(env, dev, "laptop", { account: "claude-code:bb", account_cap: 1 });
const full = await startIn(env, dev, "laptop", { account: "claude-code:bb", account_cap: 1 });
t("a full account on a box that is on is account_full as before", one.status === 201 && full.code === "account_full");
const fullAndOff = await startIn(interleaved(/INSERT INTO runs/, () => flip(sam, "dev", "laptop", false)), dev, "laptop", {
  account: "claude-code:bb", account_cap: 1,
});
t("full and switched off on the way is host_off: the box comes first", fullAndOff.code === "host_off");
await flip(sam, "dev", "laptop", true);
const backOn = await startIn(interleaved(/INSERT INTO runs/, async () => {
  await flip(sam, "dev", "laptop", false);
  await flip(sam, "dev", "laptop", true);
}), dev, "laptop", { account: "claude-code:cc", account_cap: 1 });
t("off and back on before the insert lets it in: the insert reads the switch as it is", backOn.status === 201);

/* Admission first: the switch that follows asks the new run to hand off, even mid-request. */
const admitted = await startIn(env, dev, "laptop");
const asked = await flip(sam, "dev", "laptop", false);
const admittedId = (admitted.body as { run: { id: string } }).run.id;
t(
  "a run admitted before the switch is asked to hand off by it",
  admitted.status === 201 && (asked.body as { askedToHandOff: number }).askedToHandOff >= 1 && runRow(admittedId).handoff_asked_at !== null,
);
await flip(sam, "dev", "laptop", true);
let slipped: Answer | null = null;
const switched = await answer(() =>
  putAgentHost(
    new Request("http://x/", { method: "PUT", body: JSON.stringify({ on: false }) }),
    interleaved(/UPDATE runs SET handoff_asked_at/, async () => {
      slipped = await startIn(env, dev, "laptop");
    }),
    sam,
    "dev",
    "laptop",
    new Changes(),
  ),
);
const slippedId = (slipped as Answer | null)?.body as { run: { id: string } } | undefined;
t(
  "a start admitted between the switch's read and its write is in the switch's ask",
  switched.status === 200 && slippedId !== undefined && runRow(slippedId.run.id).handoff_asked_at !== null && runRow(slippedId.run.id).stop_at !== null,
);
t("and after the switch nothing more is admitted", (await start(dev, "laptop")).code === "host_off");
await flip(sam, "dev", "laptop", true);

/* The MCP's switch_box, routed as index.ts routes it. */
const api = (viewer: Viewer): ApiCall => async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  try {
    requireWriteScope(viewer, method);
    const m = /^\/api\/agents\/([^/]+)\/hosts\/([^/]+)$/.exec(path);
    if (method !== "PUT" || !m) throw new Error(`no route ${method} ${path}`);
    const request = new Request("https://x.test/", { method, body: JSON.stringify(body ?? {}) });
    const res = await putAgentHost(request, env, personalViewer(viewer, null), decodeURIComponent(m[1]), m[2], new Changes());
    return (await res.json()) as T;
  } catch (error) {
    const err = error as { message: string; status?: number; code?: string };
    throw new CallError(err.message, err.status ?? 500, err.code ?? null);
  }
};
const tool = async (viewer: Viewer, args: Record<string, unknown>) => {
  const request = new Request("https://x.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "switch_box", arguments: args } }),
  });
  const out = (await (await handleMcp(request, viewer, api(viewer), async () => {}, "https://x.test")).json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  return { error: out.result.isError === true, text: out.result.content[0].text };
};
const listed = (await (
  await handleMcp(
    new Request("https://x.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    samToken,
    api(samToken),
    async () => {},
    "https://x.test",
  )
).json()) as { result: { tools: { name: string }[] } };
t("switch_box is listed", listed.result.tools.some((x) => x.name === "switch_box"));
const viaMcp = await tool(samToken, { agent: "@sam/dev", hostname: "server", on: true });
t("the owner's token switches a box through the MCP", !viaMcp.error && ons("dev") === "server" && JSON.parse(viaMcp.text).hosts.length === 2);
const byAgent = await tool(dev, { agent: "dev", hostname: "laptop", on: true });
t("an agent's connection is refused", byAgent.error && ons("dev") === "server");
const readOnly = await tool(samReadOnly, { agent: "dev", hostname: "laptop", on: true });
t("a read-only token is refused", readOnly.error && ons("dev") === "server");
t("a missing argument is refused", (await tool(samToken, { agent: "dev", hostname: "laptop" })).error);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} box switch checks passed`);
if (failed) process.exit(1);
