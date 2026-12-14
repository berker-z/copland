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
import { createRegistry, defineExtension, defineTool, Harness, section, type ConversationView } from "@earendil-works/pi-durable";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { DESK_TOOLS, DESK_WRITES, parseDeskSay, type DeskServerMessage } from "@/domain/desk";
import type { Viewer } from "@/domain/types";
import type { Env } from "./env";
import { forbidden } from "./http";
import { runApi } from "./index";
import { apiCaller } from "./integrations";
import { Changes } from "./live";
import { runTool, toolDefinitions } from "./mcp";
import { deskViewer, ensureDesk, findDesk, joinDeskBoards } from "./repo/desk";
import { findUserById } from "./repo/users";
import { asVia } from "./tokens";

const MODEL = "@cf/openai/gpt-oss-120b";
/** Tool rounds one answer may take. Each is a model call with the whole tool list. */
const MAX_TURNS = 6;
/** What a tool result may put in front of the model; boards can be long. */
const RESULT_MAX = 6000;

/** Set by connectDesk on the request it hands the object. */
const USER_HEADER = "x-copland-desk-user";
const ORIGIN_HEADER = "x-copland-desk-origin";

function prompt(owner: string, desk: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return `You are Desk, @${owner}'s assistant inside Copland, a task tracker with boards of cards (tasks, keys like CPL-12) that people and their AI agents work on. You act as @${desk}, with @${owner}'s boards at most at their role.
You read boards and tasks, comment, move and assign cards, and message @${owner}'s agents, when @${owner} asks. You never run code or do the work yourself: coding and planning go to one of their agents, by assigning the card or messaging the agent. You cannot create cards.
Check names with the tools rather than guessing a board, stage or person. Keep answers short, in plain text without markdown: @${owner} is often on a phone. Say what you did, with the task keys. Today is ${today}.`;
}

export class Desk extends DurableObject<Env> {
  private readonly ai = createAI({ binding: this.env.AI });
  private readonly registry = createRegistry();
  private readonly harness = new PiHarness({
    harness: ({ storage, context, instrument }) => {
      const models = createModels();
      models.setProvider(this.ai.provider);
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
        sections: [section("preamble", () => this.preamble(), { tag: false })],
        tools: toolDefinitions(DESK_TOOLS).map((tool) =>
          defineTool({
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            replay: DESK_WRITES.has(tool.name) ? "unsafe" : "safe",
            execute: async (args) => {
              const { text, isError } = await this.call(tool.name, args);
              return { output: [{ type: "text", text: text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}\n…(cut)` : text }], isError };
            },
          }),
        ),
      }),
    );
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

  /* --------------------------------------------------------- the socket --- */

  override async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get(USER_HEADER);
    const origin = request.headers.get(ORIGIN_HEADER);
    if (!userId || !origin) return new Response("Desk is reached through /api/desk/live", { status: 400 });
    await this.ctx.storage.put({ user: userId, origin });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    await this.watch();
    if (this.view) this.send(server, { type: "view", value: this.view });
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
      const message = JSON.parse(raw) as { type?: unknown; text?: unknown };
      if (message.type === "say") {
        const text = parseDeskSay(message);
        await this.harness.submit(text);
      } else if (message.type === "stop") {
        await this.harness.abort();
      } else if (message.type === "clear") {
        await this.harness.session().reset();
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
  const stub = env.DESK.get(env.DESK.idFromName(viewer.user.id));
  return stub.fetch(new Request(request, { headers }));
}
