/* ============================================================================
   Desk's agent (COPL-252): src/worker/repo/desk.ts, the Desk exception in
   src/domain/messages.ts, and the name kept for it.
   ----------------------------------------------------------------------------
   Run: npm run check. The message rule is a pure function. The agent is
   made and put on boards against the real migrations on an in-memory
   SQLite (checks/worker.ts), and its viewer is held to the board rules the
   routes use (requireBoard), so its narrow reach is the ordinary agent one.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { mayMessage } = await import("../src/domain/messages.ts");
const { DESK_NAME, deskJoins, deskViewer, ensureDesk, findDesk, joinDeskBoards } = await import("../src/worker/repo/desk.ts");
const { deskAsked } = await import("../src/domain/desk.ts");
const { requireBoard } = await import("../src/worker/access.ts");
const { Changes } = await import("../src/worker/live.ts");
const { parseName } = await import("../src/worker/routes/agents.ts");
const { findUserById } = await import("../src/worker/repo/users.ts");
type MessageParty = import("../src/domain/messages.ts").MessageParty;

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);
const throws = async (fn: () => unknown) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

/* --- who Desk may message --- */
const sam: MessageParty = { id: "sam", kind: "person", ownerId: null };
const desk: MessageParty = { id: "desk", kind: "agent", ownerId: "sam", workFrom: "owner", desk: true };
const dev: MessageParty = { id: "dev", kind: "agent", ownerId: "sam", workFrom: "owner" };
const adas: MessageParty = { id: "adas", kind: "agent", ownerId: "ada", workFrom: "members" };
const ok = (v: ReturnType<typeof mayMessage>, trusted: boolean) => v.ok && v.trusted === trusted;
const no = (v: ReturnType<typeof mayMessage>) => !v.ok;

t("Desk messages its owner's other agents, untrusted", ok(mayMessage(desk, dev), false));
t("those agents answer Desk, untrusted", ok(mayMessage(dev, desk, { reply: true }), false));
t("an agent doesn't start a conversation with Desk", no(mayMessage(dev, desk)));
t("Desk doesn't message someone else's agent, even an open one", no(mayMessage(desk, adas)) && no(mayMessage(desk, adas, { sharesBoard: true })));
t("someone else's agent doesn't answer into Desk", no(mayMessage(adas, desk, { reply: true })));
t("nobody messages Desk, its owner included: it is a chat", no(mayMessage(sam, desk)));
t("Desk still messages its owner, as any agent may", ok(mayMessage(desk, sam), true));
t("other agents still don't message each other", no(mayMessage(dev, { ...dev, id: "dev2" })));

/* --- the agent --- */
const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('ada', 'ada@x.test', 'ada');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'Mine', 'MINE', 'sam'), ('b2', 'Ada''s', 'ADA', 'ada'),
    ('b3', 'Old', 'OLD', 'sam'), ('b4', 'Not mine', 'NOPE', 'ada');
  UPDATE boards SET archived_at = '2026-01-01' WHERE id = 'b3';
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b2', 'ada', 'owner'), ('b2', 'sam', 'viewer'),
    ('b3', 'sam', 'owner'), ('b4', 'ada', 'owner');
`);
const real = d1(db);
const owner = (await findUserById(real, "sam"))!;

const made = await ensureDesk(real, owner);
t("Desk is the owner's agent, sam/desk", made.kind === "agent" && made.owner_id === "sam" && made.handle === `sam/${DESK_NAME}`);
const again = await ensureDesk(real, owner);
t("asking again finds the same Desk", again.id === made.id && (await findDesk(real, "sam"))?.id === made.id);
const row = db.prepare(`SELECT desk, work_from, paused_at FROM agents WHERE user_id = ?`).get(made.id) as { desk: number; work_from: string; paused_at: string | null };
t("it is marked as Desk, takes work from its owner only", row.desk === 1 && row.work_from === "owner" && row.paused_at === null);
t("it has no grants: no notes, no calendar", (db.prepare(`SELECT count(*) AS n FROM agent_grants WHERE agent_id = ?`).get(made.id) as { n: number }).n === 0);
t("it has no tokens", (db.prepare(`SELECT count(*) AS n FROM api_tokens WHERE user_id = ?`).get(made.id) as { n: number }).n === 0);
t("an agent has no Desk of its own", await throws(() => ensureDesk(real, made)));

const changes = new Changes();
const joined = await joinDeskBoards(real, made, changes);
t("it joins the owner's open boards, not archived ones or theirs alone", joined.sort().join(",") === "b1,b2");
const roles = db.prepare(`SELECT board_id, role FROM board_members WHERE user_id = ? ORDER BY board_id`).all(made.id) as { board_id: string; role: string }[];
t("as an editor on each", roles.every((r) => r.role === "editor") && roles.length === 2);
t("the boards' audiences hear of it", changes.events(null).has("ada") && changes.events(null).has("sam"));

const viewer = (await deskViewer(real, made))!;
t("its viewer is the agent with its owner, no token", viewer.user.id === made.id && viewer.agent?.owner.id === "sam" && !viewer.access);
t("on its owner's board it edits, never owns", (await requireBoard(real, viewer, "b1", "editor")).role === "editor" && (await throws(() => requireBoard(real, viewer, "b1", "owner"))));
t("where its owner is a viewer, so is it", (await requireBoard(real, viewer, "b2")).role === "viewer" && (await throws(() => requireBoard(real, viewer, "b2", "editor"))));
t("a board its owner isn't on is not there", await throws(() => requireBoard(real, viewer, "b4")));

db.exec(`DELETE FROM board_members WHERE board_id = 'b1' AND user_id = '${made.id}'`);
db.exec(`INSERT INTO boards (id, name, key, created_by) VALUES ('b5', 'New', 'NEW', 'sam'); INSERT INTO board_members (board_id, user_id, role) VALUES ('b5', 'sam', 'owner');`);
const later = await joinDeskBoards(real, made, new Changes());
t("later it joins boards the owner joined since, and is put back on one it was taken off (COPL-256)", later.sort().join(",") === "b1,b5");
t("so it is on every board its owner is on", !!db.prepare(`SELECT 1 FROM board_members WHERE board_id = 'b1' AND user_id = ?`).get(made.id));
t("nothing new, nothing joined", (await joinDeskBoards(real, made, new Changes())).length === 0);
db.exec(`INSERT INTO boards (id, name, key, created_by) VALUES ('b6', 'Six', 'SIX', 'sam'); INSERT INTO board_members (board_id, user_id, role) VALUES ('b6', 'sam', 'owner');`);
await deskJoins(real, "sam", new Changes());
t("a board its owner makes or joins gets it at once (deskJoins)", !!db.prepare(`SELECT 1 FROM board_members WHERE board_id = 'b6' AND user_id = ?`).get(made.id));

/* What Desk acts on (COPL-256): its owner's mentions and messages, nobody else's. */
const sams = { id: "sam", handle: "sam" };
const mention = { id: "i1", at: "2026-12-14T07:14:21.949Z", kind: "mentioned", task_id: "t", actor: "sam", actor_id: "sam", key: "COPL", number: 31, text: "@sam/desk close this out", message_id: null };
const asked = deskAsked(mention, sams);
t("its owner's mention is a request, naming the card and how to answer", !!asked && asked.includes("COPL-31") && asked.includes("close this out") && asked.includes("comment_on_task"));
t("someone else's mention stays news", deskAsked({ ...mention, actor: "ada", actor_id: "ada" }, sams) === null);
const msg = deskAsked({ ...mention, kind: "message", key: null, number: null, task_id: null, message_id: "m1" }, sams);
t("its owner's message is answered with send_message", !!msg && msg.includes('reply_to: "m1"'));
t("its owner's plain comment on a card Desk is part of is never a request", deskAsked({ ...mention, kind: "commented" }, sams) === null);

db.exec(`UPDATE agents SET paused_at = '2026-12-14' WHERE user_id = '${made.id}'`);
t("a paused Desk has no viewer, so it can't act", (await deskViewer(real, made)) === null);
db.exec(`UPDATE agents SET paused_at = NULL WHERE user_id = '${made.id}'`);
/* As deleteAgent leaves it: disabled, renamed. */
db.exec(`UPDATE users SET disabled_at = '2026-12-14', handle = 'sam/desk (deleted 1a2b)' WHERE id = '${made.id}'`);
const fresh = await ensureDesk(real, owner);
t("a deleted Desk is made fresh on next use", fresh.id !== made.id && fresh.handle === "sam/desk");

db.exec(`INSERT INTO users (id, email, handle) VALUES ('zed', 'zed@x.test', 'zed');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('zd', 'zd@agent.invalid', 'zed/desk', 'agent', 'zed');
  INSERT INTO agents (user_id, name) VALUES ('zd', 'desk');`);
const zed = (await findUserById(real, "zed"))!;
t("an agent of theirs already called desk is not taken over", await throws(() => ensureDesk(real, zed)));

t("nobody names their own agent desk", await throws(() => parseName("desk")) && !(await throws(() => parseName("desker"))));

/* --- Desk's tools (COPL-253): the MCP's own, as the Desk agent, through the routes --- */
const { DESK_TOOLS, DESK_WRITES, deskLines, parseDeskSay, DESK_MESSAGE_MAX } = await import("../src/domain/desk.ts");
const { apiRequest, CallError, runTool, toolDefinitions } = await import("../src/worker/mcp.ts");
const { getBoard } = await import("../src/worker/routes/boards.ts");
const { getTask, patchTask } = await import("../src/worker/routes/tasks.ts");
const { postComment } = await import("../src/worker/routes/comments.ts");
const { asVia, requireWriteScope } = await import("../src/worker/tokens.ts");
type Viewer = import("../src/domain/types.ts").Viewer;

const mcpSource = (await import("node:fs")).readFileSync("src/worker/mcp.ts", "utf8");
t("every Desk tool is an MCP tool", toolDefinitions(DESK_TOOLS).length === DESK_TOOLS.length && DESK_TOOLS.every((n) => mcpSource.includes(`name: "${n}",`)));
t(
  "Desk has no tool to claim, run, create or delete",
  !DESK_TOOLS.some((n) => /claim|release|heartbeat|finish_run|create_|delete_|write_|set_/.test(n)),
);
t("its writes are marked, so a crash never runs one twice", ["comment_on_task", "move_task", "update_task", "send_message"].every((n) => DESK_WRITES.has(n)) && !DESK_WRITES.has("get_task"));

db.exec(`
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('s5a', 'b5', 'todo', 0, 'todo'), ('s5b', 'b5', 'doing', 1, 'active'),
    ('s2a', 'b2', 'todo', 0, 'todo'), ('s2b', 'b2', 'doing', 1, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t5', 'b5', 1, 'Fix it', 's5a', 'sam'), ('t2', 'b2', 1, 'Ada''s', 's2a', 'ada');
`);
await joinDeskBoards(real, fresh, new Changes());
const routesEnv = { DB: real } as unknown as Parameters<typeof getTask>[0];
const routes: Array<[string, RegExp, (v: Viewer, r: Request, m: RegExpExecArray) => Promise<Response>]> = [
  ["GET", /^\/api\/tasks\/([^/]+)$/, (v, _r, m) => getTask(routesEnv, v, m[1])],
  ["GET", /^\/api\/boards\/([^/]+)$/, (v, _r, m) => getBoard(routesEnv, v, m[1])],
  ["PATCH", /^\/api\/tasks\/([^/]+)$/, (v, r, m) => patchTask(r, routesEnv, v, m[1], new Changes())],
  ["POST", /^\/api\/tasks\/([^/]+)\/comments$/, (v, r, m) => postComment(r, routesEnv, v, m[1], new Changes())],
];
const caller = (viewer: Viewer) => async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const request = apiRequest(new URL(path, "https://x.test"), method, body);
  for (const [m, re, run] of routes) {
    const match = m === method ? re.exec(path) : null;
    if (!match) continue;
    try {
      requireWriteScope(viewer, method);
      const response = await run(viewer, request, match);
      return (await response.json()) as T;
    } catch (error) {
      const e = error as { message: string; status?: number };
      throw new CallError(e.message, e.status ?? 500, null);
    }
  }
  throw new CallError(`no route in the check for ${method} ${path}`, 404, null);
};
const deskAs = (await deskViewer(real, fresh))!;
const asDesk = (name: string, args: Record<string, unknown>) =>
  asVia("Desk", () => runTool(name, args, { viewer: deskAs, call: caller(deskAs), origin: "https://x.test" }));

const moved = await asDesk("move_task", { task: "NEW-1", stage: "doing" });
t("a tool's result is compact JSON, no indentation (COPL-298)", !moved.isError && !moved.text.includes("\n") && moved.text === JSON.stringify(JSON.parse(moved.text)));
t("Desk moves a card on its owner's board", !moved.isError &&(db.prepare(`SELECT stage_id FROM tasks WHERE id = 't5'`).get() as { stage_id: string }).stage_id === "s5b");
const event = db.prepare(`SELECT actor_id, via FROM events WHERE task_id = 't5' ORDER BY rowid DESC LIMIT 1`).get() as { actor_id: string; via: string } | undefined;
t("history says it was the Desk agent, via Desk", event?.actor_id === fresh.id && event?.via === "Desk");
const said = await asDesk("comment_on_task", { task: "NEW-1", text: "On it" });
const comment = db.prepare(`SELECT author_id FROM comments WHERE task_id = 't5' ORDER BY rowid DESC LIMIT 1`).get() as { author_id: string } | undefined;
t("Desk comments as itself", !said.isError && comment?.author_id === fresh.id);
const refused = await asDesk("move_task", { task: "ADA-1", stage: "doing" });
t("where its owner is a viewer, the route refuses Desk's move", refused.isError && /editor/.test(refused.text) && (db.prepare(`SELECT stage_id FROM tasks WHERE id = 't2'`).get() as { stage_id: string }).stage_id === "s2a");
const badArgs = await asDesk("move_task", { task: "NEW-1", column: "doing" });
t("bad arguments come back as the tool's answer", badArgs.isError && /Unknown argument/.test(badArgs.text));
t("a tool outside the MCP is refused", (await runTool("nope", {}, { viewer: deskAs, call: caller(deskAs), origin: "" })).isError);

/* --- its owner's calendar (COPL-257): always read, nothing else unticked --- */
const { personalViewer } = await import("../src/worker/access.ts");
const { agentContext } = await import("../src/worker/repo/agents.ts");
const { actionWhat } = await import("../src/domain/desk.ts");
t("Desk has calendar:read with nothing ticked", deskAs.agent?.grants.join() === "calendar:read");
t("so the calendar route runs as its owner", personalViewer(deskAs, "calendar:read").user.id === "sam");
t("its owner's notes stay out of reach", await throws(() => personalViewer(deskAs, "notes:read")));
t("list_events is one of its tools, and a read", (DESK_TOOLS as readonly string[]).includes("list_events") && !DESK_WRITES.has("list_events"));
t("another agent gets no calendar it wasn't given", !(await agentContext(real, (await findUserById(real, "zd"))!))?.grants.includes("calendar:read"));
db.exec(`INSERT INTO agent_grants (agent_id, name) VALUES ('${fresh.id}', 'notes:read'), ('${fresh.id}', 'calendar:read')`);
t("ticked ones add to it, without doubling", ((await deskViewer(real, fresh))!.agent?.grants ?? []).sort().join() === "calendar:read,notes:read");
db.exec(`DELETE FROM agent_grants WHERE agent_id = '${fresh.id}'`);
t("the pane says it read the calendar, and which days", actionWhat("list_events", { from: "2026-12-14", days: 7 }) === "read your calendar 2026-12-14, 7 days" && actionWhat("list_events", {}) === "read your calendar today");

/* --- the inbox is Desk's work queue (COPL-281) --- */
const { deskInbox, markDeskRead } = await import("../src/worker/repo/desk.ts");
const { deskNewsText, withNews } = await import("../src/domain/desk.ts");
const { deskWakes } = await import("../src/domain/live.ts");
db.exec(`
  UPDATE inbox_items SET read_at = '2029-01-01' WHERE user_id = '${fresh.id}';
  INSERT INTO comments (id, task_id, author_id, text, created_at) VALUES
    ('nc1', 't5', 'sam', '@sam/desk close this out', '2020-01-01T00:00:01.000Z'),
    ('nc2', 't5', 'ada', 'Done on my side', '2030-01-01T00:00:04.000Z'),
    ('nc3', 't5', 'sam', 'thanks all', '2030-01-01T00:00:06.000Z');
  INSERT INTO messages (id, sender_id, recipient_id, text, created_at) VALUES ('nm1', 'sam', '${fresh.id}', 'On it, will report back', '2030-01-01T00:00:05.000Z');
  INSERT INTO inbox_items (id, user_id, kind, board_id, task_id, comment_id, message_id, actor_id, created_at) VALUES
    ('ni3', '${fresh.id}', 'commented', 'b5', 't5', 'nc2', NULL, 'ada', '2030-01-01T00:00:04.000Z'),
    ('ni1', '${fresh.id}', 'mentioned', 'b5', 't5', 'nc1', NULL, 'sam', '2020-01-01T00:00:01.000Z'),
    ('ni4', '${fresh.id}', 'message', NULL, NULL, NULL, 'nm1', 'sam', '2030-01-01T00:00:05.000Z'),
    ('ni5', '${fresh.id}', 'commented', 'b5', 't5', 'nc3', NULL, 'sam', '2030-01-01T00:00:06.000Z'),
    ('ni6', '${fresh.id}', 'mentioned', 'b5', 't5', 'nc2', NULL, 'ada', '2029-01-01T00:00:00.000Z'),
    ('ni7', 'sam', 'commented', 'b5', 't5', 'nc2', NULL, 'ada', '2030-01-01T00:00:04.000Z');
`);
const queue = await deskInbox(real, fresh.id);
t("its queue is every unread item of its own, oldest first, however old", queue.map((i) => i.id).join(",") === "ni1,ni6,ni3,ni4,ni5");
t(
  "its owner's mention, from long ago, and message are requests; the rest are not",
  queue.filter((i) => deskAsked(i, sams)).map((i) => i.id).join(",") === "ni1,ni4" && deskAsked(queue[0], sams)!.includes("NEW-1") && deskAsked(queue[0], sams)!.includes("close this out"),
);
t(
  "the rest is news: others' comments and mentions, not the owner's own",
  queue
    .filter((i) => !deskAsked(i, sams))
    .map((i) => deskNewsText(i, "sam"))
    .map(String)
    .join(" | ") === "@ada mentioned Desk on NEW-1: Done on my side | @ada commented on NEW-1: Done on my side | null",
);
t(
  "an agent's reply, an assignment and an unblocked card each make a line",
  deskNewsText({ ...queue[3], actor: "sam/dev", actor_id: "dev" }, "sam") === "@sam/dev replied: On it, will report back" &&
    deskNewsText({ ...queue[2], kind: "assigned" }, "sam") === "@ada assigned NEW-1 to Desk" &&
    deskNewsText({ ...queue[2], kind: "unblocked" }, "sam") === "NEW-1 can start now",
);
await markDeskRead(real, fresh.id, ["ni1", "ni3", "ni7"], "2030-01-02T00:00:00.000Z");
t(
  "marked read, an item leaves the queue; nobody else's is touched",
  (await deskInbox(real, fresh.id)).map((i) => i.id).join(",") === "ni6,ni4,ni5" &&
    !(db.prepare(`SELECT read_at FROM inbox_items WHERE id = 'ni7'`).get() as { read_at: string | null }).read_at,
);
t(
  "only an event that touched its inbox wakes Desk; a board change doesn't",
  deskWakes({ topics: ["board", "inbox"], tab: null, board: "b5" }) && !deskWakes({ topics: ["board"], tab: null, board: "b5", tasks: ["t5"] }),
);
const placed = withNews(
  [
    { kind: "you", id: "a", text: "hi", at: 10 },
    { kind: "note", id: "r", text: "New chat" },
    { kind: "desk", id: "b", text: "yo", at: 30 },
  ],
  [
    { id: "x", at: 20, text: "between" },
    { id: "y", at: 40, text: "after" },
  ],
);
t("news is placed among the lines by time", placed.map((l) => l.id).join(",") === "a,r,news-x,b,news-y");
const fsMod = await import("node:fs");
const liveSrc = fsMod.readFileSync("src/worker/live.ts", "utf8");
const deskSrc = fsMod.readFileSync("src/worker/desk.ts", "utf8");
t(
  "the hub filters before it passes an event to Desk; Desk never polls",
  liveSrc.indexOf("deskWakes(event)") > 0 && liveSrc.indexOf("deskWakes(event)") < liveSrc.indexOf(".hear(event)") && !/setInterval|setAlarm|setTimeout/.test(deskSrc),
);
t(
  "a request is submitted once, by its item, and its item read only once the turn settles",
  /operationId: OPERATION\(itemId\)/.test(deskSrc) && /\.wait\(OPERATION\(itemId\)\)\s*\.then\(\(\) => markDeskRead/.test(deskSrc),
);

/* --- the chat as the pane draws it --- */
t("a message is trimmed and capped", parseDeskSay({ text: "  hi " }) === "hi" && (await throws(() => parseDeskSay({ text: "x".repeat(DESK_MESSAGE_MAX + 1) }))) && (await throws(() => parseDeskSay({ text: " " }))));
const view = {
  entries: [
    { id: "1", kind: "pi.user", model: [{ role: "user", content: "Move NEW-1 to doing" }] },
    { id: "2", kind: "pi.system", model: [{ role: "system", content: "prompt" }] },
    { id: "3", kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", text: "hm" }, { type: "toolCall", id: "c1", name: "move_task", arguments: { task: "NEW-1", stage: "doing" } }] }] },
    { id: "4", kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", toolName: "move_task", content: [{ type: "text", text: "{}" }], isError: false }] },
    { id: "5", kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "Moved NEW-1 to doing." }] }] },
  ],
  docs: { "pi.live": { run: { turns: 1 }, generation: { message: { content: [{ type: "text", text: "Also" }] } }, tools: [{ callId: "c2", name: "get_task", status: "running" }] } },
};
const drawn = deskLines(view);
t(
  "the transcript reads as you, a compact action, and Desk, without the prompt or thinking",
  drawn.lines.map((l) => l.kind).join(",") === "you,action,desk" && drawn.lines[1].kind === "action" && drawn.lines[1].what === "moved NEW-1 doing",
);
t("a run in flight shows as busy, with its stream and running tools", drawn.live.busy && drawn.live.streaming === "Also" && drawn.live.running.join() === "get_task" && drawn.live.failure === null);
const unanswered = deskLines({ entries: [], docs: { "pi.live": { runFailure: { reason: "turn_limit" } } } });
t("a run that ended unanswered says why", !unanswered.live.busy && /too many steps/.test(unanswered.live.failure ?? ""));
t("no view yet is an empty chat", deskLines(null).lines.length === 0);

/* --- how full the context is (COPL-258) --- */
const { contextFigure, contextFull, DESK_CONTEXT_WINDOW } = await import("../src/domain/desk.ts");
const called = (id: string, usage?: Record<string, number>) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage }] });
const filled = (...entries: object[]) => deskLines({ entries: entries as never, docs: {} }).live.context;
t(
  "the context is the last model call's prompt tokens, cached ones included",
  filled(called("1", { input: 5000, output: 900 }), called("2", { input: 3000, cacheRead: 9000, cacheWrite: 100, output: 40 })) === 12100,
);
t(
  "a call that reported nothing keeps the last figure; a new chat clears it until the next call",
  filled(called("1", { input: 7000 }), called("2", { input: 0 }), called("3")) === 7000 &&
    filled(called("1", { input: 7000 }), { id: "r", kind: "pi.reset" }) === null &&
    filled(called("1", { input: 7000 }), { id: "r", kind: "pi.reset" }, called("2", { input: 6000 })) === 6000 &&
    deskLines(null).live.context === null,
);
t("the figure reads 12k / 128k, small counts whole", contextFigure(12_100) === "12k / 128k" && contextFigure(950) === "950 / 128k");
t("it warns past half the window", !contextFull(DESK_CONTEXT_WINDOW / 2) && contextFull(DESK_CONTEXT_WINDOW / 2 + 1));
const piModels = JSON.parse((await import("node:fs")).readFileSync("node_modules/@earendil-works/pi-ai/dist/providers/data/cloudflare-workers-ai.json", "utf8")) as Record<string, Record<string, { contextWindow?: number }>>;
const deskModel = /const MODEL = "([^"]+)"/.exec((await import("node:fs")).readFileSync("src/worker/desk.ts", "utf8"))?.[1];
t(
  "the window is the one Pi knows for Desk's model",
  Object.values(piModels).some((group) => deskModel !== undefined && group[`chat:${deskModel}`]?.contextWindow === DESK_CONTEXT_WINDOW),
);
const { plainText, parseDeskDecision, PROPOSE_DEFINITION, PROPOSE_TOOL, proposalReplyResult } = await import("../src/domain/desk.ts");

/* --- proposals (COPL-255) --- */
const proposing = (result?: { text: string; isError: boolean }) => ({
  entries: [
    { id: "1", kind: "pi.user", model: [{ role: "user", content: "Plan the launch" }] },
    {
      id: "2",
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Here's a plan." },
            { type: "toolCall", id: "p1", name: PROPOSE_TOOL, arguments: { board: "NEW", parent: "NEW-1", cards: [{ title: "Write copy", brief: "Short" }, { title: "Ship" }, "junk"] } },
          ],
        },
      ],
    },
    ...(result ? [{ id: "3", kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "p1", toolName: PROPOSE_TOOL, content: [{ type: "text", text: result.text }], isError: result.isError }] }] : []),
  ],
  docs: { "pi.live": result ? {} : { run: { turns: 1 }, tools: [{ callId: "p1", name: PROPOSE_TOOL, status: "running" }] } },
});
const pending = deskLines(proposing());
const card = pending.lines[2];
t(
  "a proposal shows as one waiting card after Desk's words, its odd entries dropped",
  pending.lines.map((l) => l.kind).join(",") === "you,desk,proposal" &&
    card.kind === "proposal" &&
    card.state === "pending" &&
    card.callId === "p1" &&
    card.proposal.parent === "NEW-1" &&
    card.proposal.cards.map((c) => c.title).join("|") === "Write copy|Ship",
);
t("a waiting proposal is not a running tool", pending.live.busy && pending.live.running.length === 0);
const settled = (text: string, isError = false) => deskLines(proposing({ text, isError })).lines.filter((l) => l.kind === "proposal" || l.kind === "action");
const approved = settled("Approved: created 2 of 2.\nNEW-2 Write copy\nNEW-3 Ship");
t("its result settles the card in place, with no action line", approved.length === 1 && approved[0].kind === "proposal" && approved[0].state === "approved" && /NEW-3/.test(approved[0].result ?? ""));
t("a rejection and a failure read as such", (settled("Rejected: no cards")[0] as { state: string }).state === "rejected" && (settled("Not proposed: No such board", true)[0] as { state: string }).state === "failed");
const replied = deskLines(proposing({ text: proposalReplyResult("drop the second\nand make it a story"), isError: false })).lines;
t(
  "a reply to a waiting proposal settles it as replied and shows the person's words as theirs, after the card",
  replied.map((l) => l.kind).join(",") === "you,desk,proposal,you" &&
    (replied[2] as { state: string }).state === "replied" &&
    (replied[3] as { text: string }).text === "drop the second\nand make it a story",
);
t(
  "an approval that happens to quote the reply mark is still an approval",
  (settled(`Approved: created 1 of 1.\nNEW-2 Their reply:\nx`)[0] as { state: string }).state === "approved",
);
t(
  "a decision needs a call and a yes or no",
  parseDeskDecision({ callId: "p1", approve: false }).approve === false && (await throws(() => parseDeskDecision({ callId: "p1", approve: "yes" }))) && (await throws(() => parseDeskDecision({ approve: true }))),
);
t(
  "the proposal tool takes only a board, a parent and cards, and isn't an MCP tool",
  Object.keys(PROPOSE_DEFINITION.inputSchema.properties).join() === "board,parent,cards" && !mcpSource.includes(`name: "${PROPOSE_TOOL}"`) && !(DESK_TOOLS as readonly string[]).includes(PROPOSE_TOOL),
);
const stale = proposing();
stale.docs["pi.live"] = {};
const lastCall = stale.entries[1].model[0] as { stopReason?: string };
lastCall.stopReason = "length";
const staleLines = deskLines(stale);
t(
  "a proposal whose run ended unanswered no longer offers buttons, and a cut-off answer says so",
  staleLines.lines[2].kind === "proposal" && staleLines.lines[2].state === "failed" && /cut off/.test(staleLines.live.failure ?? ""),
);
const deskSource = (await import("node:fs")).readFileSync("src/worker/desk.ts", "utf8");
t(
  "only the pane's messages signal a proposal: approval from decide, a reply from say; approving goes through create_task",
  (deskSource.match(/harness\.signal\(/g) ?? []).length === 2 &&
    (deskSource.match(/harness\.signal\(taskId, DECISION,/g) ?? []).length === 1 &&
    (deskSource.match(/harness\.signal\(taskId, REPLY,/g) ?? []).length === 1 &&
    /type === "decide"/.test(deskSource) &&
    /this\.call\("create_task"/.test(deskSource),
);
t(
  "the model's markdown and its odd hyphen come out plain, so keys stay keys",
  plainText("Moved **LNCH‑2** to *doing*, see a*b*c") === "Moved LNCH-2 to doing, see a*b*c",
);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} desk checks passed`);
if (failed) process.exit(1);
