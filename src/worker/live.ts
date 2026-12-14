/* ============================================================================
   Live updates: one Durable Object per user, holding that user's open tabs.
   ----------------------------------------------------------------------------
   A route that changes something says who should hear about it and which
   topics changed (Changes, below), and for a board write which board and
   tasks (COPL-151, domain/live.ts BoardChange). After the response
   succeeds, each of those users' hubs sends that to every tab it holds,
   and the tabs refetch. A personal write reaches its author's other tabs; a board write
   reaches every member of the board.

   Per user rather than one hub for the instance: nobody's socket carries
   anything about a board they are not on, and the fan-out is exactly the
   board's member list.

   The hibernation API keeps idle sockets free: the object is evicted between
   messages, the sockets stay open on Cloudflare's side, and keepalive pings
   are answered by the auto-response without waking it.

   Nothing is replayed. What is stored is each board version's change, in
   the board's log (Changes.record, COPL-210): a tab that reconnects, or
   finds it missed an event, asks the board what changed since the version
   it holds and patches that in, or reads the board whole when the log
   can't say. A missed message costs a read, never a stale screen.

   Desk listens too (COPL-256), without a socket: its agent's hub, told
   whose Desk it is (forwardToDesk), passes each event that touched the
   agent's inbox on to that Desk object (desk.ts hear), which works through
   its unread items (COPL-281). Board changes stay in the hub.

   The daemon and the box listen too (COPL-62), with a Bearer token in the
   upgrade's Authorization header, resolved like any other request. A socket
   lands in its principal's own hub: an agent's token hears what is sent to
   the agent (its inbox, its boards), never its owner's. Such a socket
   remembers its token, and every broadcast first checks the token is still
   good, so revoking it, pausing the agent or disabling the owner closes the
   socket at the next message instead of leaving it listening.

   The same sockets say whether an agent's daemon is connected (COPL-126):
   listening() returns the tokens of the sockets in this hub that were opened
   or answered a ping within the daemon's own silence limit. A ping wakes
   nothing, but the runtime records when it answered one
   (getWebSocketAutoResponseTimestamp), so this costs one call to the hub.
   A daemon names its host on the upgrade (HOST_HEADER, COPL-135), which
   the socket keeps, so the hub also says which hosts an agent is live on,
   and one live on two at once is exact rather than guessed.
   ========================================================================== */

import { DurableObject } from "cloudflare:workers";
import { HOST_HEADER, parseHostname } from "@/domain/hosts";
import { deskWakes, listeningSockets, onlyOverlap, type BoardChange, type Listening, type LiveEvent, type LiveTopic } from "@/domain/live";
import type { Viewer } from "@/domain/types";
import type { Env } from "./env";
import { forbidden } from "./http";
import { changeLogStatements, versionOf, wholeChangeStatements } from "./repo/boards";
import { liveTokenIds } from "./tokens";

const PING = "ping";
const PONG = "pong";
/** Set by connectLive on the request it hands the hub; whatever a client sent under it is dropped. */
const TOKEN_HEADER = "x-copland-live-token";
/** Where a Desk agent's hub keeps whose Desk it is (forwardToDesk). */
const DESK_OWNER = "desk-owner";
/** The close code for a socket whose token stopped working; the client's next attempt gets a 401. */
const CREDENTIAL_GONE = 4001;

interface Attachment {
  /** The API token the socket was opened with; absent for a browser tab. */
  tokenId?: string;
  /** The host its daemon named (HOST_HEADER); absent when it named none. */
  host?: string;
  /** When it was opened (ms); absent on a socket opened before COPL-126. */
  openedAt?: number;
}

export class LiveHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** The upgrade, already authenticated by the Worker (connectLive). */
  override async fetch(request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const tokenId = request.headers.get(TOKEN_HEADER);
    const host = tokenId ? parseHostname(request.headers.get(HOST_HEADER)) : null;
    server.serializeAttachment({ ...(tokenId ? { tokenId } : {}), ...(host ? { host } : {}), openedAt: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Called over RPC after a write; sends to every open socket whose credential still works. */
  async broadcast(event: LiveEvent): Promise<void> {
    const message = JSON.stringify(event);
    const sockets = this.ctx.getWebSockets();
    const tokenOf = (socket: WebSocket) => (socket.deserializeAttachment() as Attachment | null)?.tokenId;
    const tokenIds = [...new Set(sockets.map(tokenOf).filter((id): id is string => !!id))];
    const live = tokenIds.length > 0 ? await liveTokenIds(this.env.DB, tokenIds) : new Set<string>();
    for (const socket of sockets) {
      const tokenId = tokenOf(socket);
      try {
        if (tokenId && !live.has(tokenId)) socket.close(CREDENTIAL_GONE, "token no longer valid");
        else socket.send(message);
      } catch {
        /* Closing under us; webSocketClose tidies up. */
      }
    }
    /*
     * A Desk agent's hub has no sockets of its own; it passes what touched
     * the agent's inbox to its owner's Desk (COPL-256), and nothing else:
     * Desk is on every board, and a board change is no work for it (COPL-281).
     */
    if (!deskWakes(event)) return;
    const owner = await this.deskOwner();
    if (owner) {
      try {
        await this.env.DESK.get(this.env.DESK.idFromName(owner)).hear(event);
      } catch (error) {
        console.warn("desk news failed", error);
      }
    }
  }

  /** The owner whose Desk this hub's agent is, as forwardToDesk stored it; read once per instance. */
  private deskOwnerHeld: Promise<string | null> | undefined;
  private deskOwner(): Promise<string | null> {
    this.deskOwnerHeld ??= this.ctx.storage.get<string>(DESK_OWNER).then((owner) => owner ?? null);
    return this.deskOwnerHeld;
  }

  /** Called over RPC by connectDesk on the Desk agent's own hub: pass what this hub hears to that owner's Desk. */
  async forwardToDesk(ownerId: string): Promise<void> {
    if ((await this.deskOwner()) === ownerId) return;
    await this.ctx.storage.put(DESK_OWNER, ownerId);
    this.deskOwnerHeld = Promise.resolve(ownerId);
  }

  /**
   * Called over RPC: the tokens with a socket here heard from lately, so a
   * daemon that is still connected, and the host each named
   * (listeningSockets). Whether each token still works is the caller's to
   * check (liveTokenIds), as broadcast does.
   */
  async listening(): Promise<Listening[]> {
    const sockets = this.ctx.getWebSockets().map((socket) => {
      const attachment = (socket.deserializeAttachment() as Attachment | null) ?? {};
      return {
        ...(attachment.tokenId ? { tokenId: attachment.tokenId } : {}),
        ...(attachment.host ? { host: attachment.host } : {}),
        openedAt: attachment.openedAt ?? 0,
        pongAt: this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? null,
      };
    });
    return listeningSockets(sockets, Date.now());
  }

  /* Tabs only ever send the ping, which the auto-response takes. */
  override async webSocketMessage(): Promise<void> {}

  override async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    /* 1005/1006 mean no code was given; close() refuses those. */
    socket.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
  }
}

/** Have the Desk agent's hub pass what it hears to its owner's Desk (LiveHub.forwardToDesk). */
export async function forwardToDesk(env: Env, deskId: string, ownerId: string): Promise<void> {
  await hub(env, deskId).forwardToDesk(ownerId);
}

function hub(env: Env, userId: string): DurableObjectStub<LiveHub> {
  return env.LIVE.get(env.LIVE.idFromName(userId));
}

/**
 * GET /api/live: hand a WebSocket to its principal's hub. A browser tab
 * comes with its session cookie, and a WebSocket is not bound by CORS, so
 * the Origin check is what keeps another site from opening one with that
 * cookie. A daemon comes with a Bearer token instead, which no web page can
 * put on a WebSocket, so it needs no Origin. A run's secret is refused: it
 * dies with its run, and a socket would outlive it.
 */
export async function connectLive(request: Request, env: Env, url: URL, viewer: Viewer): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return new Response("Expected a WebSocket upgrade", { status: 426 });
  }
  const access = viewer.access;
  if (!access && request.headers.get("origin") !== url.origin) throw forbidden("Cross-origin WebSocket refused");
  if (access?.runId) throw forbidden("A run's secret cannot listen for live updates; use the agent's own token");
  const headers = new Headers(request.headers);
  headers.delete(TOKEN_HEADER);
  headers.delete("authorization");
  if (access) headers.set(TOKEN_HEADER, access.tokenId);
  return hub(env, viewer.user.id).fetch(new Request(request, { headers }));
}

/**
 * Which of these principals have a daemon connected right now (COPL-126),
 * and from which hosts (COPL-135): a socket in their own hub, opened with
 * one of their tokens, heard from within the daemon's silence limit
 * (LiveHub.listening), and that token still good (liveTokenIds: not revoked
 * or expired, the agent not paused, its owner not disabled). A socket lands
 * in the hub of the token's principal, so an agent's hub holds only its own
 * tokens: the box listens for its owner, and the daemon for each agent with
 * that agent's token (daemon/core/src/agent.rs). A principal is in the map
 * when it is connected at all, with the hosts its sockets named (null for
 * one that named none). One RPC per principal; a hub that fails to answer
 * counts as not connected.
 */
export async function liveHosts(env: Env, userIds: string[]): Promise<Map<string, (string | null)[]>> {
  const heard = await Promise.all(
    userIds.map((id) =>
      hub(env, id)
        .listening()
        .then((sockets) => sockets.map((s) => ({ id, ...s })))
        .catch((error: unknown) => {
          console.warn("live listening failed", error);
          return [];
        }),
    ),
  );
  const pairs = heard.flat();
  const live = await liveTokenIds(env.DB, [...new Set(pairs.map((p) => p.tokenId))]);
  const out = new Map<string, (string | null)[]>();
  for (const p of pairs.filter((p) => live.has(p.tokenId))) {
    const hosts = out.get(p.id) ?? [];
    if (!hosts.includes(p.host)) hosts.push(p.host);
    out.set(p.id, hosts);
  }
  return out;
}

/** Two notes about the same board in one request, as one: tasks and assignees joined, a version only when both agree. */
function merge(a: BoardChange, b: BoardChange): BoardChange {
  const out: BoardChange = { board: a.board };
  if (a.version !== undefined && a.version === b.version) out.version = a.version;
  if (a.tasks && b.tasks) out.tasks = [...new Set([...a.tasks, ...b.tasks])];
  if (a.assignees || b.assignees) out.assignees = [...new Set([...(a.assignees ?? []), ...(b.assignees ?? [])])];
  if (a.overlap || b.overlap) out.overlap = true;
  return out;
}

/**
 * What a request changed, collected by its route and sent once the response
 * is known to be a success. A failed write sends nothing, whatever the route
 * noted before it failed.
 *
 * A user hears one event per request, or, when the request changed boards
 * they are on, one per board (the first carrying every topic), so each
 * says which board it is about (domain/live.ts BoardChange).
 */
export class Changes {
  private readonly byUser = new Map<string, { topics: Set<LiveTopic>; boards: Map<string, BoardChange> }>();
  /** Each board change as its route noted it, before any merge, for the board's change log (record). */
  private readonly noted: BoardChange[] = [];
  /** The version record gave each board whose change was more than its tasks. */
  private readonly wholeAt = new Map<string, number>();

  private of(id: string) {
    let entry = this.byUser.get(id);
    if (!entry) this.byUser.set(id, (entry = { topics: new Set(), boards: new Map() }));
    return entry;
  }

  /** These users should refetch these topics. */
  notify(userIds: Iterable<string>, ...topics: LiveTopic[]): void {
    for (const id of userIds) {
      const entry = this.of(id);
      for (const t of topics) entry.topics.add(t);
    }
  }

  /** These users (the board's audience) should hear what changed on one board, and these other topics. */
  board(userIds: Iterable<string>, change: BoardChange, ...topics: LiveTopic[]): void {
    this.noted.push(change);
    for (const id of userIds) {
      const entry = this.of(id);
      entry.topics.add("board");
      for (const t of topics) entry.topics.add(t);
      const held = entry.boards.get(change.board);
      entry.boards.set(change.board, held ? merge(held, change) : change);
    }
  }

  /** The events each user hears, in the order they are sent. */
  events(tab: string | null): Map<string, LiveEvent[]> {
    const out = new Map<string, LiveEvent[]>();
    for (const [userId, { topics, boards }] of this.byUser) {
      const all = [...topics];
      if (boards.size === 0) out.set(userId, [{ topics: all, tab }]);
      else out.set(userId, [...boards.values()].map((change, i) => ({ topics: i === 0 ? all : ["board"], tab, ...this.versioned(change) })));
    }
    return out;
  }

  /** A change of more than tasks, with the version record gave it: one a tab reads whole without asking first. */
  private versioned(change: BoardChange): BoardChange {
    const at = this.wholeAt.get(change.board);
    return at !== undefined && change.version === undefined && !change.tasks ? { ...change, version: at } : change;
  }

  /**
   * Write what each version this request made changed into its board's log
   * (migrations/0039_board_changes.sql), which GET /api/boards/:id/changes
   * answers from: the tasks a versioned change named, or, for one that
   * changed more than tasks (no version of its own), a new version recorded
   * as such, once per board. A change of only overlap is no version's. A
   * write whose record fails leaves a version with no row, which the read
   * answers "read it whole": never wrong, only dearer.
   */
  async record(db: D1Database): Promise<void> {
    const statements: D1PreparedStatement[] = [];
    const whole: string[] = [];
    const seen = new Set<string>();
    for (const change of this.noted) {
      if (onlyOverlap(change)) continue;
      if (change.version === undefined) {
        if (!whole.includes(change.board)) whole.push(change.board);
        continue;
      }
      const at = `${change.board} ${change.version}`;
      if (seen.has(at)) continue;
      seen.add(at);
      statements.push(...changeLogStatements(db, change.board, change.version, change.tasks ?? null));
    }
    /* Each whole change's bump, by where it sits in the batch. */
    const bumps = whole.map((board) => {
      const at = statements.length;
      statements.push(...wholeChangeStatements(db, board));
      return [board, at] as const;
    });
    if (!statements.length) return;
    const results = await db.batch(statements);
    for (const [board, at] of bumps) {
      const version = versionOf(results[at]);
      if (version !== undefined) this.wholeAt.set(board, version);
    }
  }

  /** Run under waitUntil so it never slows or fails the write. The log is written first, so a tab that hears an event can ask about it. */
  publish(env: Env, ctx: ExecutionContext, tab: string | null): void {
    ctx.waitUntil(
      (async () => {
        try {
          await this.record(env.DB);
        } catch (error) {
          console.warn("recording board changes failed", error);
        }
        await Promise.all(
          [...this.events(tab)].map(async ([userId, events]) => {
            const target = hub(env, userId);
            try {
              for (const event of events) await target.broadcast(event);
            } catch (error) {
              console.warn("live broadcast failed", error);
            }
          }),
        );
      })(),
    );
  }
}
