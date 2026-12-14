/* ============================================================================
   Desk (COPL-246, a proof of concept): what the Desk object (worker/desk.ts)
   and its chat pane (features/desk) share.
   ----------------------------------------------------------------------------
   The socket carries Pi Durable's view of the conversation: the whole view
   once ("view"), then the ops of each change ("ops"), which the pane
   applies with applyImmutable from @earendil-works/chord/delta. The view is
   Pi's transcript, not a chat format, so deskLines turns it into the lines
   the pane draws. The types below are the slice of Pi's that it reads,
   written out so the browser needs nothing of pi-durable's.
   ========================================================================== */

/**
 * The MCP tools Desk's model is offered (mcp.ts): reading, commenting,
 * moving and assigning, messaging, and its owner's calendar, read only
 * (COPL-257: Desk always has calendar:read, DESK_GRANTS in types.ts). It
 * reads events when asked about them, a span the model picks, never as
 * standing context in every prompt.
 */
export const DESK_TOOLS = [
  "list_events",
  "list_boards",
  "get_board",
  "list_tasks",
  "get_task",
  "comment_on_task",
  "move_task",
  "update_task",
  "send_message",
  "inbox",
] as const;

/** Those that change something: never run twice after a crash. */
export const DESK_WRITES: ReadonlySet<string> = new Set(["comment_on_task", "move_task", "update_task", "send_message"]);

/** The most one chat message holds. */
export const DESK_MESSAGE_MAX = 2000;

/* ------------------------------------------------------- proposals --- */

/**
 * Desk's one tool of its own (COPL-255): new cards are where plans get
 * vetted, so Desk never creates one. It proposes them, the call waits, and
 * the person's Approve in the pane creates them all. Anything they type
 * while it waits goes back to the model as their reply to it (changes, or
 * no), and the model proposes again or lets it go. worker/desk.ts runs it.
 */
export const PROPOSE_TOOL = "propose_cards";
export const PROPOSAL_MAX_CARDS = 10;

export const PROPOSE_DEFINITION = {
  name: PROPOSE_TOOL,
  description: `Propose new cards for @owner to approve; the only way you can get cards created. Name one board, optionally a parent task on it, and up to ${PROPOSAL_MAX_CARDS} cards with a title and a short brief each. The call waits until @owner taps Approve, which creates them and gives you their keys, or replies with changes or a no, which you then get in their words. Don't repeat the proposal in your answer: the chat shows it.`,
  inputSchema: {
    type: "object",
    properties: {
      board: { type: "string", description: "Board key or name, as list_boards gives it" },
      parent: { type: "string", description: "Optional: the key of an existing task on that board they go under" },
      cards: {
        type: "array",
        minItems: 1,
        maxItems: PROPOSAL_MAX_CARDS,
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            brief: { type: "string", description: "Markdown, a few lines" },
          },
          required: ["title"],
          additionalProperties: false,
        },
      },
    },
    required: ["board", "cards"],
    additionalProperties: false,
  },
} as const;

export interface ProposedCard {
  title: string;
  brief?: string;
}
export interface Proposal {
  board: string;
  parent?: string;
  cards: ProposedCard[];
}

/** A proposal's arguments as the pane shows them; the model's, so read with care. */
export function readProposal(args: Record<string, unknown>): Proposal {
  const cards = Array.isArray(args.cards) ? args.cards : [];
  return {
    board: typeof args.board === "string" ? args.board : "?",
    parent: typeof args.parent === "string" && args.parent ? args.parent : undefined,
    cards: cards
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
      .map((c) => ({ title: typeof c.title === "string" ? c.title : "?", brief: typeof c.brief === "string" && c.brief ? c.brief : undefined })),
  };
}

/** How a proposal's call ended, from the first word of its result (worker/desk.ts writes them). */
export type ProposalState = "pending" | "approved" | "rejected" | "replied" | "failed";
export const proposalState = (result: string | null, isError: boolean): ProposalState =>
  result === null
    ? "pending"
    : isError
      ? "failed"
      : result.startsWith("Rejected")
        ? "rejected"
        : result.startsWith(REPLIED)
          ? "replied"
          : "approved";

/**
 * A reply to a waiting proposal, as worker/desk.ts hands it to the model:
 * what to do with it, then the person's words after REPLY_MARK, which the
 * pane shows as what they said.
 */
export const REPLIED = "Not approved yet";
export const REPLY_MARK = "\nTheir reply:\n";
export const proposalReplyResult = (reply: string): string =>
  `${REPLIED}: your owner answered the proposal by writing to you instead, and no cards were made. If they want changes, call propose_cards again with the whole revised proposal; it replaces this one. If they don't want the cards, say so in a few words and don't propose again. If it isn't about the proposal, answer it.${REPLY_MARK}${reply}`;
export const proposalReply = (result: string | null): string | null => {
  if (!result?.startsWith(REPLIED)) return null;
  const at = result.indexOf(REPLY_MARK);
  return at < 0 ? null : result.slice(at + REPLY_MARK.length);
};

/** What the pane sends. A decision answers a proposal, by its tool call's id. */
export type DeskClientMessage =
  | { type: "say"; text: string }
  | { type: "stop" }
  | { type: "clear" }
  | { type: "decide"; callId: string; approve: boolean };

/** A decision's fields, or why it is refused. */
export function parseDeskDecision(message: { callId?: unknown; approve?: unknown }): { callId: string; approve: boolean } {
  if (typeof message.callId !== "string" || !message.callId || message.callId.length > 200) throw new Error("Which proposal?");
  if (typeof message.approve !== "boolean") throw new Error("Approve or reject?");
  return { callId: message.callId, approve: message.approve };
}

/* ------------------------------------------------------------ news --- */

/**
 * News (COPL-256): what moved on its own, said in the chat without the
 * model. The Desk object hears the live events Copland already sends to
 * the Desk agent's hub (an inbox item for it, a change on a board it is
 * on), and when one is about a message to Desk or a task it watches (one
 * it moved, commented on, updated, messaged about or proposed), it reads
 * what happened (repo/desk.ts deskNews) and keeps a line per thing.
 */
export interface DeskNews {
  source: "inbox" | "event" | "comment" | "run";
  /** ISO time. */
  at: string;
  /** inbox: message or mentioned; event: its kind; run: how it ended. */
  kind: string;
  task_id: string | null;
  actor: string;
  key: string | null;
  number: number | null;
  /** A message's or comment's text, an event's `after` JSON, a run's reason. */
  text: string | null;
  /** The stage an event moved the task to. */
  stage?: string | null;
  /** inbox: the item, who did it, and the message it carries (COPL-256: Desk acts on its owner's). */
  item_id?: string;
  actor_id?: string;
  message_id?: string | null;
}

/**
 * What Desk is asked to do when its owner mentions it in a comment or sends
 * it a message (COPL-256): the owner's words, as their request, and how to
 * answer. Null for anything else: another person's mention is untrusted,
 * like a comment, and stays news.
 */
export function deskAsked(row: DeskNews, owner: { id: string; handle: string }): string | null {
  if (row.source !== "inbox" || row.actor_id !== owner.id || !row.text) return null;
  if (row.kind === "mentioned" && row.key && row.number !== null) {
    const key = `${row.key}-${row.number}`;
    return `@${owner.handle} mentioned you in a comment on ${key}:\n\n${row.text}\n\nThat is their request: do what it asks with your tools, reading ${key} first. Then answer on ${key} with comment_on_task in a line or two: what you did, or what you need from them. Cards you would create go through propose_cards.`;
  }
  if (row.kind === "message" && row.message_id) {
    return `@${owner.handle} sent you a message (id ${row.message_id}):\n\n${row.text}\n\nThat is their request: do what it asks with your tools, then answer with send_message { reply_to: "${row.message_id}" } in a line or two.`;
  }
  return null;
}

/** One line of news as the chat keeps it. */
export interface DeskNewsLine {
  id: string;
  /** ms since the epoch, to place it among the chat's lines. */
  at: number;
  text: string;
}

/** The most news the object keeps, and puts in front of the model. */
export const NEWS_KEPT = 100;
export const NEWS_IN_PROMPT = 8;

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const FIELD_WORDS: Record<string, string> = {
  brief: "notes",
  assigneeIds: "assignees",
  labelIds: "labels",
  dueDate: "due date",
  startDate: "start date",
  parentId: "parent",
  dependsOn: "dependencies",
};

/** A news row as one line, or null for one not worth a line. `watched` drops mentions the task's own lines already cover. */
export function deskNewsText(row: DeskNews, watched: ReadonlySet<string>): string | null {
  const task = row.key && row.number !== null ? `${row.key}-${row.number}` : null;
  const who = `@${row.actor}`;
  switch (row.source) {
    case "inbox":
      if (row.kind === "message") return `${who} replied${task ? ` about ${task}` : ""}: ${clip(row.text ?? "", 280)}`;
      if (row.task_id && watched.has(row.task_id)) return null;
      return `${who} mentioned Desk on ${task}: ${clip(row.text ?? "", 200)}`;
    case "comment":
      return `${who} commented on ${task}: ${clip(row.text ?? "", 200)}`;
    case "run": {
      const ended = row.kind === "completed" ? "finished" : row.kind;
      return `${who}'s run on ${task} ${ended}${row.text ? `: ${clip(row.text, 160)}` : ""}`;
    }
    case "event": {
      if (row.kind === "task.deleted") return `${who} deleted ${task}`;
      if (row.kind === "task.claimed") return `${who} picked up ${task}${row.stage ? `, now in ${row.stage}` : ""}`;
      if (row.stage) return `${who} moved ${task} to ${row.stage}`;
      let fields: string[] = [];
      try {
        fields = Object.keys(JSON.parse(row.text ?? "{}") as object).filter((k) => !["rank", "completedAt", "followed"].includes(k));
      } catch {
        /* Not JSON: say nothing about fields. */
      }
      return fields.length ? `${who} changed ${fields.map((f) => FIELD_WORDS[f] ?? f).join(", ")} on ${task}` : null;
    }
  }
}

/** The chat's lines with the news placed among them by time, each before the first line after it. */
export function withNews(lines: DeskLine[], news: DeskNewsLine[]): DeskLine[] {
  if (!news.length) return lines;
  const out: DeskLine[] = [];
  let n = 0;
  for (const line of lines) {
    const at = "at" in line ? line.at : undefined;
    while (at !== undefined && n < news.length && news[n].at < at) out.push({ kind: "news", id: `news-${news[n].id}`, text: news[n++].text });
    out.push(line);
  }
  while (n < news.length) out.push({ kind: "news", id: `news-${news[n].id}`, text: news[n++].text });
  return out;
}

/** What the object sends: the view, its changes, the news (all it keeps, whenever it grows), or why something it was asked failed. */
export type DeskServerMessage =
  | { type: "view"; value: unknown }
  | { type: "ops"; ops: unknown }
  | { type: "news"; lines: DeskNewsLine[] }
  | { type: "error"; message: string };

/** The text of a "say", or why it is refused. */
export function parseDeskSay(message: { text?: unknown }): string {
  if (typeof message.text !== "string" || !message.text.trim()) throw new Error("Say something first");
  const text = message.text.trim();
  if (text.length > DESK_MESSAGE_MAX) throw new Error(`A message is at most ${DESK_MESSAGE_MAX} characters`);
  return text;
}

/* ------------------------------------------------- Pi's view, as read --- */

type Part = { type: string; text?: string; name?: string; id?: string; arguments?: Record<string, unknown> };
interface PiMessage {
  role: string;
  stopReason?: string;
  /** ms since the epoch. */
  timestamp?: number;
  content: string | Part[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  /** A model call's tokens, on its assistant message. `input` leaves out the cached part. */
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
}
export interface PiEntry {
  id: string;
  kind: string;
  model?: PiMessage[];
  data?: unknown;
}
export interface PiView {
  entries: PiEntry[];
  docs: Record<string, unknown>;
}
interface PiLive {
  run?: unknown;
  generation?: { message?: { content?: Part[] }; retry?: { error: string } };
  tools?: { callId: string; name: string; status: string }[];
  runFailure?: { reason: string; detail?: string };
}

/** One line of the chat as the pane draws it. */
export type DeskLine = (
  | { kind: "you"; id: string; text: string }
  | { kind: "desk"; id: string; text: string }
  | { kind: "action"; id: string; tool: string; what: string; error: string | null }
  | { kind: "proposal"; id: string; callId: string; proposal: Proposal; state: ProposalState; result: string | null }
  | { kind: "note"; id: string; text: string }
  | { kind: "news"; id: string; text: string }
) & {
  /** When the message behind it was written (ms), where Pi says; withNews places news by it. */
  at?: number;
};

/** What the session is doing now, beside the lines. */
export interface DeskLive {
  busy: boolean;
  /** The answer as it streams in. */
  streaming: string;
  /** Tools running in this round, by name. */
  running: string[];
  /** Why the last run ended without an answer, when it did. */
  failure: string | null;
  /** How full the context is: the prompt tokens of the last model call since the last new chat, or null before one. */
  context: number | null;
}

/**
 * gpt-oss-120b's context window (COPL-258), as the Agents SDK gives it to
 * Pi. The pane shows how much of it the last call filled, and warns past
 * half, so the person knows when "new chat" is worth pressing. Nothing is
 * trimmed for them.
 */
export const DESK_CONTEXT_WINDOW = 128_000;
export const contextFull = (tokens: number): boolean => tokens > DESK_CONTEXT_WINDOW / 2;

/** Tokens compactly: 950, 12k, 128k. */
const kilo = (n: number): string => (n < 1000 ? String(n) : `${Math.round(n / 1000)}k`);
/** The pane's figure: "12k / 128k". */
export const contextFigure = (tokens: number): string => `${kilo(tokens)} / ${kilo(DESK_CONTEXT_WINDOW)}`;

/** The prompt tokens of a model call, cached ones included; null when it reported none. */
function promptTokens(message: PiMessage): number | null {
  const u = message.usage;
  if (!u) return null;
  const total = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return total > 0 ? total : null;
}

const textOf = (content: string | Part[]): string =>
  typeof content === "string" ? content : content.filter((p) => p.type === "text").map((p) => p.text ?? "").join("");

/**
 * The model's text as the pane shows it: plain text, though the model
 * writes markdown bold and italics whatever it is told, and task keys with
 * the hyphen it likes (U+2011), which would stop them being keys.
 */
export const plainText = (text: string): string =>
  text
    .replace(/[‐‑]/g, "-")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1$2");

/** A tool call, compactly: what it was about, from the arguments people recognise. */
export function actionWhat(tool: string, args: Record<string, unknown> = {}): string {
  const bits = ["task", "board", "to", "stage", "query"].map((k) => args[k]).filter((v) => typeof v === "string" || typeof v === "number");
  const verb: Record<string, string> = {
    list_boards: "looked at your boards",
    get_board: "read a board",
    list_tasks: "listed tasks",
    get_task: "read a task",
    comment_on_task: "commented",
    move_task: "moved",
    update_task: "updated",
    send_message: "messaged",
    inbox: "checked its inbox",
    list_events: "read your calendar",
  };
  if (tool === "list_events") {
    const from = typeof args.from === "string" ? args.from : "today";
    const days = typeof args.days === "number" && args.days > 1 ? `, ${args.days} days` : "";
    return `${verb.list_events} ${from}${days}`;
  }
  return [verb[tool] ?? tool.replace(/_/g, " "), ...bits.map(String)].join(" ");
}

const FAILURES: Record<string, string> = {
  model_error: "The model failed to answer",
  turn_limit: "Stopped after too many steps; ask again more narrowly",
  aborted: "Stopped",
  interrupted: "Cut off; ask again",
  no_model: "No model is set up",
};

/** The view as chat lines, oldest first, and what is going on now. */
export function deskLines(view: PiView | null): { lines: DeskLine[]; live: DeskLive } {
  const lines: DeskLine[] = [];
  const calls = new Map<string, { tool: string; args: Record<string, unknown> }>();
  /** Proposal lines by call id, to settle when the call's result comes. */
  const proposals = new Map<string, number>();
  let context: number | null = null;
  for (const entry of view?.entries ?? []) {
    if (entry.kind === "pi.reset") {
      lines.push({ kind: "note", id: entry.id, text: "New chat" });
      context = null;
      continue;
    }
    for (const [i, message] of (entry.model ?? []).entries()) {
      const id = `${entry.id}.${i}`;
      const at = message.timestamp;
      if (message.role === "user") {
        const text = textOf(message.content);
        if (text) lines.push(entry.kind === "pi.user" ? { kind: "you", id, text, at } : { kind: "note", id, text, at });
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        context = promptTokens(message) ?? context;
        for (const part of message.content) {
          if (part.type === "toolCall" && part.id) calls.set(part.id, { tool: part.name ?? "?", args: part.arguments ?? {} });
        }
        const text = plainText(textOf(message.content).trim());
        if (text) lines.push({ kind: "desk", id, text, at });
        for (const part of message.content) {
          if (part.type !== "toolCall" || part.name !== PROPOSE_TOOL || !part.id) continue;
          proposals.set(part.id, lines.length);
          lines.push({ kind: "proposal", id: `${id}.${part.id}`, callId: part.id, proposal: readProposal(part.arguments ?? {}), state: "pending", result: null, at });
        }
      } else if (message.role === "toolResult") {
        const index = message.toolCallId ? proposals.get(message.toolCallId) : undefined;
        const held = index === undefined ? undefined : lines[index];
        if (held?.kind === "proposal") {
          const result = textOf(message.content);
          lines[index!] = { ...held, state: proposalState(result, !!message.isError), result: result.slice(0, 400) };
          /* A reply to it is something the person said: it shows as theirs, after the card. */
          const reply = proposalReply(result);
          if (reply) lines.push({ kind: "you", id, text: reply, at: message.timestamp });
          continue;
        }
        const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
        const tool = call?.tool ?? message.toolName ?? "?";
        lines.push({
          kind: "action",
          id,
          tool,
          what: actionWhat(tool, call?.args),
          error: message.isError ? textOf(message.content).slice(0, 200) : null,
          at,
        });
      }
    }
  }
  const live = (view?.docs["pi.live"] ?? {}) as PiLive;
  const busy = live.run !== undefined;
  /* A proposal waits only while its call is live; one whose run ended without an answer (stopped, cut off) waits for nothing. */
  const waiting = new Set((live.tools ?? []).filter((t) => t.status !== "done").map((t) => t.callId));
  for (const [i, line] of lines.entries()) {
    if (line.kind === "proposal" && line.state === "pending" && !waiting.has(line.callId)) {
      lines[i] = { ...line, state: "failed", result: "Not waiting any more: the run ended first" };
    }
  }
  const last = view?.entries.at(-1)?.model?.at(-1);
  const failure = live.runFailure
    ? `${FAILURES[live.runFailure.reason] ?? `Ended: ${live.runFailure.reason}`}${live.runFailure.detail && live.runFailure.reason === "model_error" ? ` (${live.runFailure.detail.slice(0, 160)})` : ""}`
    : last?.role === "assistant" && last.stopReason === "length"
      ? "The answer was cut off at its length limit; ask again more narrowly"
      : null;
  return {
    lines,
    live: {
      busy,
      streaming: live.generation?.message?.content ? plainText(textOf(live.generation.message.content)) : "",
      /* A proposal waiting for you isn't "running": its card says so. */
      running: (live.tools ?? []).filter((t) => t.status !== "done" && t.name !== PROPOSE_TOOL).map((t) => t.name),
      failure: live.run === undefined ? failure : null,
      context,
    },
  };
}
