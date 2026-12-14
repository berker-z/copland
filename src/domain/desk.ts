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

/** The MCP tools Desk's model is offered (mcp.ts): reading, commenting, moving and assigning, messaging. */
export const DESK_TOOLS = [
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

/** What the pane sends. */
export type DeskClientMessage = { type: "say"; text: string } | { type: "stop" } | { type: "clear" };

/** What the object sends: the view, its changes, or why something it was asked failed. */
export type DeskServerMessage =
  | { type: "view"; value: unknown }
  | { type: "ops"; ops: unknown }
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
  content: string | Part[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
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
export type DeskLine =
  | { kind: "you"; id: string; text: string }
  | { kind: "desk"; id: string; text: string }
  | { kind: "action"; id: string; tool: string; what: string; error: string | null }
  | { kind: "note"; id: string; text: string };

/** What the session is doing now, beside the lines. */
export interface DeskLive {
  busy: boolean;
  /** The answer as it streams in. */
  streaming: string;
  /** Tools running in this round, by name. */
  running: string[];
  /** Why the last run ended without an answer, when it did. */
  failure: string | null;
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
  };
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
  for (const entry of view?.entries ?? []) {
    if (entry.kind === "pi.reset") {
      lines.push({ kind: "note", id: entry.id, text: "New chat" });
      continue;
    }
    for (const [i, message] of (entry.model ?? []).entries()) {
      const id = `${entry.id}.${i}`;
      if (message.role === "user") {
        const text = textOf(message.content);
        if (text) lines.push(entry.kind === "pi.user" ? { kind: "you", id, text } : { kind: "note", id, text });
      } else if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === "toolCall" && part.id) calls.set(part.id, { tool: part.name ?? "?", args: part.arguments ?? {} });
        }
        const text = plainText(textOf(message.content).trim());
        if (text) lines.push({ kind: "desk", id, text });
      } else if (message.role === "toolResult") {
        const call = message.toolCallId ? calls.get(message.toolCallId) : undefined;
        const tool = call?.tool ?? message.toolName ?? "?";
        lines.push({
          kind: "action",
          id,
          tool,
          what: actionWhat(tool, call?.args),
          error: message.isError ? textOf(message.content).slice(0, 200) : null,
        });
      }
    }
  }
  const live = (view?.docs["pi.live"] ?? {}) as PiLive;
  const failure = live.runFailure
    ? `${FAILURES[live.runFailure.reason] ?? `Ended: ${live.runFailure.reason}`}${live.runFailure.detail && live.runFailure.reason === "model_error" ? ` (${live.runFailure.detail.slice(0, 160)})` : ""}`
    : null;
  return {
    lines,
    live: {
      busy: live.run !== undefined,
      streaming: live.generation?.message?.content ? plainText(textOf(live.generation.message.content)) : "",
      running: (live.tools ?? []).filter((t) => t.status !== "done").map((t) => t.name),
      failure: live.run === undefined ? failure : null,
    },
  };
}
