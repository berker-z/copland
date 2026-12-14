/* ============================================================================
   Desk: a chat with a small model that reads your boards and steers your
   agents (COPL-253, a proof of concept under COPL-246).
   ----------------------------------------------------------------------------
     GET /api/desk/live   the chat pane's WebSocket (connectDesk, below)

   One Durable Object per person, like LiveHub, holding one conversation:
   Pi Durable's root session, run by the Agents SDK's PiHarness. Pi keeps
   the transcript, the queue of what was said while it was busy, the model
   calls and the tool calls in the object's SQLite (its tables start with
   pi_), and picks a run back up after an eviction. This file gives it the
   model, Copland's tools and a short system prompt, and carries the
   session to the pane: the view once, then Pi's ops (session.watch()),
   which the pane applies with applyImmutable (features/desk).

   The model is gpt-oss-120b on Workers AI (the AI binding), which the
   Free plan allows; the spike (COPL-249) has why. Every message costs
   tokens for the tool list, so the tools are a trimmed set of the MCP's
   (DESK_TOOLS): reading, commenting, moving and assigning, messaging. No
   claim, run, heartbeat or finish: Desk steers, it doesn't execute, and it
   has no token for those to hang off anyway.

   The tools are the MCP's own (mcp.ts runTool), called in-process as the
   person's Desk agent (repo/desk.ts deskViewer) through apiCaller, so the
   routes check its grants and roles like anyone's, and under
   asVia("Desk"), so history says "via Desk". The agent row is read again
   for each call: pause Desk in settings and its next call is refused.

   The socket is the person's own, from the app: a session cookie (or the
   local dev user), never a token, from our own origin, like /api/live's.
   ========================================================================== */

import { DurableObject } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineSignal, defineTool, Harness, section, type ConversationView, type TaskId } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import {
  DESK_TOOLS,
  DESK_WRITES,
  deskAsked,
  deskNewsText,
  NEWS_IN_PROMPT,
  NEWS_KEPT,
  type DeskNews,
  type DeskNewsLine,
  parseDeskDecision,
  parseDeskSay,
  PROPOSE_DEFINITION,
  proposalReplyResult,
  readProposal,
  type DeskServerMessage,
  type Proposal,
} from "@/domain/desk";
import type { LiveEvent } from "@/domain/live";
import type { Viewer } from "@/domain/types";
import type { Env } from "./env";
import { forbidden } from "./http";
import { runApi } from "./index";
import { apiCaller } from "./integrations";
import { Changes, forwardToDesk } from "./live";
import { runTool, toolDefinitions } from "./mcp";
import { deskNews, deskViewer, ensureDesk, findDesk, joinDeskBoards } from "./repo/desk";
import { nowIso } from "./http";
import { findUserById } from "./repo/users";
import { asVia } from "./tokens";

const MODEL = "@cf/openai/gpt-oss-120b";
/** Tool rounds one answer may take. Each is a model call with the whole tool list. */
const MAX_TURNS = 6;
/** What a tool result may put in front of the model; boards can be long. */
const RESULT_MAX = 6000;
/**
 * The most one model call writes, its reasoning included. Pi sends no
 * max_tokens and Workers AI then stops gpt-oss at 256, which cut a
 * three-card proposal off mid-argument (stopReason "length").
 */
const MAX_OUTPUT = 4096;

/** The provider, with max_tokens on every chat request that doesn't set one. */
function withMaxTokens<P extends { streamSimple: (...args: never[]) => unknown }>(provider: P, maxTokens: number): P {
  return new Proxy(provider, {
    get(target, key) {
      if (key === "streamSimple") {
        const stream = target.streamSimple as (model: unknown, context: unknown, options?: { maxTokens?: number }) => unknown;
        return (model: unknown, context: unknown, options?: { maxTokens?: number }) =>
          stream.call(target, model, context, { ...options, maxTokens: options?.maxTokens ?? maxTokens });
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Set by connectDesk on the request it hands the object. */
const USER_HEADER = "x-copland-desk-user";
const ORIGIN_HEADER = "x-copland-desk-origin";
const DESK_HEADER = "x-copland-desk-agent";
/** How many tasks Desk watches for news at once, newest first. */
const WATCH_MAX = 50;

/** The person's answer to a proposal, delivered to its parked call under the call's id. */
const DECISION = defineSignal({ name: "copland.desk-decision", version: 1, schema: obj({ approve: bool() }) });
/** What the person typed while a proposal waited: their reply to it, which wakes the call instead of queuing behind it. */
const REPLY = defineSignal({ name: "copland.desk-reply", version: 1, schema: obj({ text: str() }) });
/** Where a parked proposal's Pi task id is kept, by call id, for the pane's decision to find. */
const PROPOSAL_KEY = (callId: string) => `proposal:${callId}`;

function prompt(owner: string, desk: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return `You are Desk, @${owner}'s assistant inside Copland, a task tracker with boards of cards (tasks, keys like CPL-12) that people and their AI agents work on. You act as @${desk}, with @${owner}'s boards at most at their role.
You read boards and tasks, comment, move and assign cards, and message @${owner}'s agents, when @${owner} asks. You can read @${owner}'s calendar with list_events when they ask about their time (today, a day, a week; ask for no more days than the question needs), and you cannot change it. Their events are private: never put them in a comment or a message unless @${owner} asks you to. You never run code or do the work yourself: coding and planning go to one of their agents, by assigning the card or messaging the agent. You cannot create cards yourself: propose them with propose_cards: @${owner} approves them, or replies with changes and you propose again.
Check names with the tools rather than guessing a board, stage or person. Keep answers short, in plain text without markdown: @${owner} is often on a phone. Say what you did, with the task keys. Today is ${today}.`;
}

export class Desk extends DurableObject<Env> {
  private readonly ai = createAI({ binding: this.env.AI });
  private readonly registry = createRegistry();
  private readonly harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(withMaxTokens(this.ai.provider, MAX_OUTPUT));
      return Harness.open(
        storage,
        instrument({ models, registry: this.registry, settings: { afterFailedRun: "withdraw", retry: { maxRetries: 1 } } }),
        context,
      );
    },
    defaults: { model: this.ai(MODEL), maxTurns: MAX_TURNS },
    agentName: "desk",
  });
  /* Wakes Pi from the object's alarm after an eviction; nothing here calls it. */
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  /** The session as the pane has it, kept by the watch; sent whole to a socket that joins. */
  private view: ConversationView | null = null;
  private watching: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    /* The pane's keepalive, answered without waking the object. */
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.registry.install(
      defineExtension({
        name: "copland",
        sections: [section("preamble", () => this.preamble(), { tag: false }), section("news", () => this.newsForPrompt())],
        tools: [
          ...toolDefinitions(DESK_TOOLS).map((tool) =>
            defineTool({
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
              replay: DESK_WRITES.has(tool.name) ? "unsafe" : "safe",
              execute: async (args) => {
                const { text, isError } = await this.call(tool.name, args);
                /* A task it changed, or messaged someone about, is one whose news it reports. */
                const task = (args as { task?: unknown }).task;
                if (!isError && DESK_WRITES.has(tool.name) && typeof task === "string") await this.watchTasks([task]);
                return { output: [{ type: "text", text: text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n…(cut)` : text }], isError };
              },
            }),
          ),
          defineTool({
            name: PROPOSE_DEFINITION.name,
            description: PROPOSE_DEFINITION.description,
            parameters: PROPOSE_DEFINITION.inputSchema,
            /* It creates cards once woken; a crash midway must not create them twice. */
            replay: "unsafe",
            /*
             * First run: check the board (and parent) exist for Desk, then park
             * on the person's decision, keyed by the call. The pane shows the
             * proposal from the call's arguments in the transcript. Woken by
             * the decision (webSocketMessage "decide") or by a reply (a "say"
             * while it waits), it runs again: an approval creates the cards
             * one by one through create_task, as Desk; a reply goes back to
             * the model in the person's words, to propose again or not.
             */
            execute: async (args, api, context) => {
              const proposal = readProposal(args as Record<string, unknown>);
              const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], isError });
              const decided = api.wake ? await api.readSignal(DECISION, api.callId, context) : undefined;
              const replied = api.wake && !decided ? await api.readSignal(REPLY, api.callId, context) : undefined;
              if (!decided && !replied) {
                const board = await this.call("get_board", { board: proposal.board });
                if (board.isError) return text(`Not proposed: ${board.text}`, true);
                if (proposal.parent) {
                  const parent = await this.call("get_task", { task: proposal.parent });
                  if (parent.isError) return text(`Not proposed: ${parent.text}`, true);
                }
                await this.ctx.storage.put(PROPOSAL_KEY(api.callId), api.taskId);
                return { kind: "sleep", signals: [DECISION.key(api.callId), REPLY.key(api.callId)] };
              }
              await this.ctx.storage.delete(PROPOSAL_KEY(api.callId));
              if (replied) return text(replied.kind === "value" ? proposalReplyResult(replied.value.text) : "The proposal expired; no cards were made.");
              if (decided?.kind !== "value" || !decided.value.approve) return text(
                  "Rejected by your owner: they don't want these cards, and none were made. Nothing went wrong. Don't propose again unless they ask; say so briefly, and ask what they'd change if it isn't clear.",
                );
              return text(await this.createCards(proposal));
            },
            cancel: async (_args, api) => {
              await this.ctx.storage.delete(PROPOSAL_KEY(api.callId));
            },
          }),
        ],
      }),
    );
  }

  /** An approved proposal's cards, made through create_task as Desk; what was made and what wasn't. */
  private async createCards(proposal: Proposal): Promise<string> {
    const made: string[] = [];
    const failed: string[] = [];
    for (const card of proposal.cards) {
      const args: Record<string, unknown> = { board: proposal.board, title: card.title };
      if (card.brief) args.brief = card.brief;
      if (proposal.parent) args.parent = proposal.parent;
      const { text, isError } = await this.call("create_task", args);
      const key = isError ? null : (JSON.parse(text) as { created?: { key?: string } }).created?.key;
      if (key) made.push(`${key} ${card.title}`);
      else failed.push(`"${card.title}": ${text.slice(0, 200)}`);
    }
    await this.watchTasks(made.map((m) => m.split(" ")[0]));
    return [`Approved: created ${made.length} of ${proposal.cards.length}.`, ...made, ...failed.map((f) => `Not created ${f}`)].join("\n");
  }

  /** The person this Desk is for, and the origin links point at, as connectDesk first said. */
  private async who(): Promise<{ userId: string; origin: string } | null> {
    const [userId, origin] = await Promise.all([this.ctx.storage.get<string>("user"), this.ctx.storage.get<string>("origin")]);
    return userId && origin ? { userId, origin } : null;
  }

  private async preamble(): Promise<string> {
    const who = await this.who();
    const owner = who ? await findUserById(this.env.DB, who.userId) : null;
    return prompt(owner?.handle ?? "the user", owner ? `${owner.handle}/desk` : "desk");
  }

  /** The Desk agent as a viewer, read now, so a pause takes effect at the next call. */
  private async viewer(): Promise<{ viewer: Viewer; origin: string } | null> {
    const who = await this.who();
    if (!who) return null;
    const desk = await findDesk(this.env.DB, who.userId);
    const viewer = desk ? await deskViewer(this.env.DB, desk) : null;
    return viewer ? { viewer, origin: who.origin } : null;
  }

  /** One of Copland's tools as the Desk agent, through the routes. */
  private async call(name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
    const found = await this.viewer();
    if (!found) return { text: "Desk is paused or deleted; its owner can turn it back on in settings › agents.", isError: true };
    const { viewer, origin } = found;
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => this.ctx.waitUntil(promise),
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    const call = apiCaller(viewer, new URL(origin), (request, target, v, tab) => runApi(this.env, ctx, request, target, v, tab));
    return asVia("Desk", () => runTool(name, args, { viewer, call, origin }));
  }

  /* ----------------------------------------------------------- news --- */

  /**
   * Watch these tasks (keys) for news: the newest WATCH_MAX, by id. The
   * first watch starts the news clock, so nothing older is told.
   */
  private async watchTasks(keys: string[]): Promise<void> {
    const parsed = keys.map((k) => /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/.exec(k.trim())).filter((m) => m !== null);
    if (!parsed.length) return;
    const { results } = await this.env.DB.prepare(
      `SELECT t.id FROM tasks t JOIN boards b ON b.id = t.board_id
        WHERE (b.key, t.number) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?1))`,
    )
      .bind(JSON.stringify(parsed.map((m) => [m[1].toUpperCase(), Number(m[2])])))
      .all<{ id: string }>();
    const held = (await this.ctx.storage.get<string[]>("watch")) ?? [];
    const watch = [...held.filter((id) => !results.some((r) => r.id === id)), ...results.map((r) => r.id)].slice(-WATCH_MAX);
    await this.ctx.storage.put("watch", watch);
    if (!(await this.ctx.storage.get("news-since"))) await this.ctx.storage.put("news-since", new Date().toISOString());
  }

  /** The news kept, oldest first. */
  private async news(): Promise<DeskNewsLine[]> {
    return (await this.ctx.storage.get<DeskNewsLine[]>("news")) ?? [];
  }

  private hearing: Promise<void> = Promise.resolve();

  /**
   * Called over RPC by the Desk agent's hub with each live event it gets
   * (live.ts forwardToDesk). Most are nothing to Desk: a change on one of
   * the owner's boards to a task it doesn't watch costs only a storage read
   * here. An inbox change, or one naming a watched task, reads what
   * happened since the last news (repo/desk.ts deskNews), keeps a line per
   * thing and sends the news to every open pane. A mention or message from
   * its owner is a request (COPL-256): it is put to the model as a turn of
   * its own, and its inbox item marked read. Anything else never runs the
   * model, which sees the latest news in its prompt next time it is asked.
   * One at a time, so two events never tell the same thing twice.
   */
  async hear(event: LiveEvent): Promise<void> {
    this.hearing = this.hearing.then(() => this.takeNews(event)).catch((error: unknown) => console.warn("desk news failed", error));
    await this.hearing;
  }

  private async takeNews(event: LiveEvent): Promise<void> {
    const watch = new Set((await this.ctx.storage.get<string[]>("watch")) ?? []);
    const inbox = event.topics.includes("inbox");
    if (!inbox && !(event.tasks ?? []).some((id) => watch.has(id))) return;
    const [deskId, since] = await Promise.all([this.ctx.storage.get<string>("desk"), this.ctx.storage.get<string>("news-since")]);
    if (!deskId) return;
    const from = since ?? new Date().toISOString();
    const rows = await deskNews(this.env.DB, deskId, [...watch], from);
    if (!since) await this.ctx.storage.put("news-since", from);
    if (!rows.length) return;
    const fresh = rows
      .map((row, i) => ({ row, text: deskNewsText(row, watch), i }))
      .filter((n): n is { row: DeskNews; text: string; i: number } => n.text !== null)
      .map(({ row, text, i }) => ({ id: `${Date.parse(row.at)}-${i}`, at: Date.parse(row.at), text }));
    const news = [...(await this.news()), ...fresh].slice(-NEWS_KEPT);
    await this.ctx.storage.put({ news, "news-since": rows[rows.length - 1].at });
    await this.actOn(rows);
    if (!fresh.length) return;
    const message = { type: "news", lines: news } as const;
    for (const socket of this.ctx.getWebSockets()) this.send(socket, message);
  }

  /** Its owner's mentions and messages among `rows`, each put to the model, and their inbox items marked read. */
  private async actOn(rows: DeskNews[]): Promise<void> {
    const who = await this.who();
    const owner = who ? await findUserById(this.env.DB, who.userId) : null;
    if (!owner) return;
    const asked = rows.flatMap((row) => {
      const text = deskAsked(row, owner);
      return text && row.item_id ? [{ text, item: row.item_id }] : [];
    });
    if (!asked.length) return;
    await this.env.DB.prepare(`UPDATE inbox_items SET read_at = ?2 WHERE id IN (SELECT value FROM json_each(?1)) AND read_at IS NULL`)
      .bind(JSON.stringify(asked.map((a) => a.item)), nowIso())
      .run();
    await this.watch();
    for (const { text } of asked) await this.harness.submit(text);
  }

  /**
   * Called by deskOn (COPL-256) whenever its owner opens the app: whose Desk
   * it is and the origin its links point at, as the pane's socket says, so it
   * can act on a mention before the pane was ever opened.
   */
  async setup(userId: string, origin: string, deskId: string): Promise<void> {
    await this.ctx.storage.put({ user: userId, origin, desk: deskId });
    if (!(await this.ctx.storage.get("news-since"))) await this.ctx.storage.put("news-since", new Date().toISOString());
  }

  /** The latest news, for the model: it hears of things only when it is next asked. */
  private async newsForPrompt(): Promise<string | undefined> {
    const news = (await this.news()).slice(-NEWS_IN_PROMPT);
    if (!news.length) return undefined;
    return `What happened lately on its own, oldest first (already shown to the user; mention it only if it matters to what they ask):\n${news
      .map((n) => `${new Date(n.at).toISOString().slice(0, 16).replace("T", " ")} ${n.text}`)
      .join("\n")}`;
  }

  /* --------------------------------------------------------- the socket --- */

  override async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get(USER_HEADER);
    const origin = request.headers.get(ORIGIN_HEADER);
    const deskId = request.headers.get(DESK_HEADER);
    if (!userId || !origin || !deskId) return new Response("Desk is reached through /api/desk/live", { status: 400 });
    await this.ctx.storage.put({ user: userId, origin, desk: deskId });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    await this.watch();
    if (this.view) this.send(server, { type: "view", value: this.view });
    this.send(server, { type: "news", lines: await this.news() });
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Watch the root session while anyone has the pane open: the view once,
   * then each change's ops to every socket. A watch lives in memory, so after
   * an eviction the next socket or message opens a new one and everyone gets
   * its view again.
   */
  private watch(): Promise<void> {
    this.watching ??= (async () => {
      const watch = await this.harness.session().watch();
      this.view = watch.value;
      const fresh = { type: "view", value: watch.value } as const;
      for (const socket of this.ctx.getWebSockets()) this.send(socket, fresh);
      watch.start(async (call) => {
        if (call.kind !== "value") return;
        this.view = call.value;
        const message = { type: "ops", ops: call.ops } as DeskServerMessage;
        for (const socket of this.ctx.getWebSockets()) this.send(socket, message);
      });
      void watch.closed.then(() => {
        this.watching = null;
      });
    })().catch((error: unknown) => {
      this.watching = null;
      throw error;
    });
    return this.watching;
  }

  private send(socket: WebSocket, message: DeskServerMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* Closing under us. */
    }
  }

  override async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return;
    if (raw === "ping") return socket.send("pong");
    try {
      await this.watch();
      const message = JSON.parse(raw) as { type?: unknown; text?: unknown; callId?: unknown; approve?: unknown };
      if (message.type === "say") {
        const text = parseDeskSay(message);
        /* A proposal waiting holds the run, so what is said then is the reply to it; otherwise it would queue behind a call waiting on the person. */
        const waiting = await this.ctx.storage.list<TaskId>({ prefix: PROPOSAL_KEY("") });
        const [key, taskId] = [...waiting].at(-1) ?? [];
        const replied = key && taskId !== undefined ? await this.harness.signal(taskId, REPLY, key.slice(PROPOSAL_KEY("").length), { text }) : undefined;
        if (replied !== "delivered") await this.harness.submit(text);
      } else if (message.type === "stop") {
        await this.harness.abort();
      } else if (message.type === "clear") {
        await this.harness.session().reset();
      } else if (message.type === "decide") {
        /* Only the person's socket gets here: the model has no way to answer its own proposal. */
        const { callId, approve } = parseDeskDecision(message);
        const taskId = await this.ctx.storage.get<TaskId>(PROPOSAL_KEY(callId));
        if (taskId === undefined) throw new Error("That proposal is no longer waiting");
        const result = await this.harness.signal(taskId, DECISION, callId, { approve });
        if (result !== "delivered") throw new Error(result === "duplicate" ? "Already answered" : "That proposal is no longer waiting");
      }
    } catch (error) {
      this.send(socket, { type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }

  override async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    socket.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
  }
}

/**
 * Desk on for a person (COPL-256), whenever they open the app (GET
 * /api/live, from a tab): their Desk agent made if they have none, put on
 * every board they are on, its hub passing it what it hears, and its object
 * told whose it is. Quietly nothing when it can't be: a disabled person, or
 * an agent of theirs already called desk.
 */
export async function deskOn(env: Env, ctx: ExecutionContext, ownerId: string, origin: string): Promise<void> {
  const owner = await findUserById(env.DB, ownerId);
  if (!owner || owner.kind !== "person" || owner.disabled_at) return;
  const desk = await ensureDesk(env.DB, owner).catch(() => null);
  if (!desk) return;
  const changes = new Changes();
  await joinDeskBoards(env.DB, desk, changes);
  changes.publish(env, ctx, null);
  await forwardToDesk(env, desk.id, owner.id);
  await env.DESK.get(env.DESK.idFromName(owner.id)).setup(owner.id, origin, desk.id);
}

/**
 * GET /api/desk/live: the chat pane's socket, to the person's own Desk.
 * mine(null) in index.ts already keeps agents out; this keeps tokens out
 * too (Desk is the app's, not a script's) and checks the Origin, as
 * connectLive does for a cookie. The first use makes the person's Desk
 * agent and every use puts it on boards they joined since (repo/desk.ts).
 */
export async function connectDesk(request: Request, env: Env, ctx: ExecutionContext, url: URL, viewer: Viewer): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }
  if (viewer.access) throw forbidden("Desk is used from the app, not with a token");
  if (request.headers.get("origin") !== url.origin) throw forbidden("Cross-origin WebSocket refused");
  const owner = await findUserById(env.DB, viewer.user.id);
  if (!owner) throw forbidden("No such user");
  const desk = await ensureDesk(env.DB, owner);
  const changes = new Changes();
  await joinDeskBoards(env.DB, desk, changes);
  changes.publish(env, ctx, null);
  if (!(await deskViewer(env.DB, desk))) throw forbidden("Desk is paused; turn it back on in settings › agents");
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.set(USER_HEADER, viewer.user.id);
  headers.set(ORIGIN_HEADER, url.origin);
  headers.set(DESK_HEADER, desk.id);
  /* Its agent's hub passes on what it hears, for the news (COPL-256). */
  await forwardToDesk(env, desk.id, viewer.user.id);
  const stub = env.DESK.get(env.DESK.idFromName(viewer.user.id));
  return stub.fetch(new Request(request, { headers }));
}
