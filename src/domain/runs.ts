/* ============================================================================
   Runs and claims: the rules both sides read (migrations/0015_runs_claims.sql,
   0018_interactive_runs.sql).
   ----------------------------------------------------------------------------
   Two kinds of run. A supervised run is started by a launcher (the daemon, a
   script) that holds the process and renews the run while it lives. An
   interactive run is a chat session (Claude Code, Codex in a terminal): the
   Worker makes one for a credential the first time it claims a task without
   a run's secret, and any call with that credential renews it (a Claude Code
   hook calls the MCP's `heartbeat` on every tool use).

   One lease per kind, the same for a run and its claims: a run not heard from
   for that long is stale, and its claims not renewed for that long have
   lapsed. Any call a run makes renews both, so the two always agree.
   Whatever reads a run or a claim compares against the clock; the one sweep
   (worker/deadRuns.ts, on the Worker's cron) ends supervised runs past their
   lease so the tasks they held go back (COPL-97).
   ========================================================================== */

import type { RunStep, RunUsage, Spent } from "./types";

export const RUN_KINDS = ["supervised", "interactive"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** How long a supervised run's silence is tolerated: its claims lapse and it reads as stale after this. */
export const RUN_LEASE_MS = 10 * 60 * 1000;

/**
 * How long a run asked to hand off because its box was turned off has
 * before its daemon is told to stop it (COPL-264): GET /api/runs/:id says
 * stop once this much has passed since the ask.
 */
export const BOX_OFF_GRACE_MS = 15 * 60 * 1000;

/**
 * The same for an interactive run. A little longer, because a chat session
 * goes quiet while its person reads and types; with the hook renewing it on
 * every tool use, fifteen quiet minutes means nobody is at the session.
 */
export const INTERACTIVE_LEASE_MS = 15 * 60 * 1000;

export const leaseFor = (kind: RunKind) => (kind === "interactive" ? INTERACTIVE_LEASE_MS : RUN_LEASE_MS);

export const RUN_ENDINGS = ["completed", "failed", "cancelled"] as const;
export type RunEnding = (typeof RUN_ENDINGS)[number];

/** How long the reason a finish gives may be (COPL-136): a line like "exit 1 after 3.8s", never a log. */
export const RUN_REASON_MAX = 160;

/**
 * A finish's reason as it is stored: on one line, trimmed, null when there
 * is none. Undefined when it can't be one: not a string, or longer than
 * RUN_REASON_MAX once on one line.
 */
export function runReason(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length > RUN_REASON_MAX) return undefined;
  return line || null;
}

/**
 * A run's runtime account (COPL-234), as POST /api/runs takes it: the
 * daemon's hash of the runtime and who is signed in to it, never an email.
 * 1 to 64 of letters, digits, `:`, `.`, `_` and `-`, starting with a letter
 * or digit. Null when it is none of those.
 */
export function parseRunAccount(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const account = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(account) ? account : null;
}

/** The most runs going at once a daemon may say its account takes. */
export const ACCOUNT_CAP_MAX = 100;

/** An account as people see it: its first six characters past any `runtime:` prefix ("3f2a91"). */
export const shortAccount = (account: string) => account.slice(account.lastIndexOf(":") + 1).slice(0, 6);

/** The most a usage count may be: far past any run, well inside a safe integer. */
export const USAGE_MAX = 1e12;

/**
 * A finish's `usage` (COPL-71) as it is stored, null when there is none, or
 * undefined when it can't be one. Token counts are whole numbers from 0 to
 * USAGE_MAX, all four required; costUsd, turns and durationMs are optional
 * and null when left out; resumed and fromHandoff are false unless said.
 */
export function runUsage(value: unknown): RunUsage | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  const count = (x: unknown) => typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= USAGE_MAX;
  const optional = (x: unknown, ok: (x: unknown) => boolean) => x === undefined || x === null || ok(x);
  const known = new Set(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd", "turns", "durationMs", "resumed", "fromHandoff"]);
  if (Object.keys(v).some((k) => !known.has(k))) return undefined;
  if (![v.inputTokens, v.outputTokens, v.cacheReadTokens, v.cacheWriteTokens].every(count)) return undefined;
  const dollars = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1e6;
  if (!optional(v.costUsd, dollars) || !optional(v.turns, count) || !optional(v.durationMs, count)) return undefined;
  if (!optional(v.resumed, (x) => typeof x === "boolean") || !optional(v.fromHandoff, (x) => typeof x === "boolean")) return undefined;
  return {
    inputTokens: v.inputTokens as number,
    outputTokens: v.outputTokens as number,
    cacheReadTokens: v.cacheReadTokens as number,
    cacheWriteTokens: v.cacheWriteTokens as number,
    costUsd: (v.costUsd as number | null | undefined) ?? null,
    turns: (v.turns as number | null | undefined) ?? null,
    durationMs: (v.durationMs as number | null | undefined) ?? null,
    resumed: v.resumed === true,
    fromHandoff: v.fromHandoff === true,
  };
}

/* ------------------------------------------------------------------ steps -- */

/** How many of a run's steps Copland keeps (COPL-278): the newest, oldest dropped first. */
export const STEPS_KEPT = 20;
/** How long a step's tool name may be ("bash", "mcp__copland__claim_task"). */
export const STEP_TOOL_MAX = 60;
/** How long a step's target may be: a path, a command's first words, a PR number. Longer is cut, never refused. */
export const STEP_TARGET_MAX = 80;
/** A run on the same step this long reads as possibly stuck. */
export const STEP_STUCK_MS = 10 * 60 * 1000;
/** A supervised run that has sent no step this long after it started reads as possibly stuck, unless its launcher said it can't report steps. */
export const NO_STEP_STUCK_MS = 5 * 60 * 1000;
/** A run's steps tell its owner's tabs at most once in this long (POST /api/runs/:id/steps). */
export const STEP_TELL_MS = 5 * 1000;

/**
 * A step's target as it is kept: on one line, trimmed, cut to
 * STEP_TARGET_MAX with an ellipsis. It names what the tool worked on, never
 * what came back, so cutting it loses nothing that matters.
 */
export function stepTarget(value: string): string | null {
  const line = value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  if (!line) return null;
  return line.length > STEP_TARGET_MAX ? `${line.slice(0, STEP_TARGET_MAX - 1)}…` : line;
}

/**
 * A step as sent (POST /api/runs/:id/steps, heartbeat's step): { tool,
 * target?, at? }, or undefined when it can't be one. tool is 1 to
 * STEP_TOOL_MAX of letters, digits, `_`, `-`, `.` and `:`; target any
 * string, cut to size; at an ISO time, now when left out, and never later
 * than now (a clock ahead is pulled back to it).
 */
export function parseStep(value: unknown, now = new Date().toISOString()): RunStep | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some((k) => k !== "tool" && k !== "target" && k !== "at")) return undefined;
  if (typeof v.tool !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(v.tool) || v.tool.length > STEP_TOOL_MAX) return undefined;
  if (v.target !== undefined && v.target !== null && typeof v.target !== "string") return undefined;
  let at = now;
  if (v.at !== undefined && v.at !== null) {
    if (typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return undefined;
    const iso = new Date(v.at).toISOString();
    at = iso < now ? iso : now;
  }
  return { tool: v.tool, target: typeof v.target === "string" ? stepTarget(v.target) : null, at };
}

/** A run's kept steps with new ones added: in time order, the newest STEPS_KEPT, the same step at the same time once. */
export function keepSteps(kept: RunStep[], added: RunStep[]): RunStep[] {
  const seen = new Set<string>();
  const all = [...kept, ...added]
    .filter((s) => {
      const key = `${s.at}\u0000${s.tool}\u0000${s.target ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.at.localeCompare(b.at));
  return all.slice(-STEPS_KEPT);
}

/**
 * Whether a running run looks stuck (COPL-277): on the same step for
 * STEP_STUCK_MS, or, for a supervised run, no step at all NO_STEP_STUCK_MS
 * after it started. An interactive run that never sent a step is a chat
 * session without the reporting, not stuck, and so is a supervised run
 * whose launcher said at its start that its runtime can't report steps
 * (COPL-312: a Claude Code command without stream-json). An ended run is
 * never stuck.
 */
export function runStuck(
  r: { status: "running" | RunEnding | RunStatus; kind: RunKind; startedAt: string; stepAt: string | null; stepsReported: boolean },
  now = Date.now(),
): boolean {
  if (r.status !== "running") return false;
  if (r.stepAt) return Date.parse(r.stepAt) + STEP_STUCK_MS < now;
  return r.kind === "supervised" && r.stepsReported && Date.parse(r.startedAt) + NO_STEP_STUCK_MS < now;
}

/** "edit src/x.ts": a step the way the app says it. */
export const stepLine = (s: Pick<RunStep, "tool" | "target">) => (s.target ? `${s.tool} ${s.target}` : s.tool);

/** Every token a run's model read or wrote: in, out, and both ways through the cache. */
export const tokensOf = (u: Pick<RunUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">) =>
  u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/** "1.2M", "48k", "312": a token count the way the app says it. */
export function tokenCount(n: number): string {
  const short = (x: number) => (x >= 10 ? String(Math.round(x)) : String(Math.round(x * 10) / 10));
  if (n >= 999_500) return `${short(n / 1e6)}M`;
  if (n >= 1e3) return `${short(n / 1e3)}k`;
  return String(n);
}

/** "$0.84", "$12", "<$0.01": a cost the way the app says it. */
export function dollars(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(usd >= 10 ? 0 : 2)}`;
}

/** "in 12k, out 3.1k, cache read 1.2M, cache write 40k": where the tokens went, for a tooltip. */
export const tokenBreakdown = (u: Pick<RunUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">) =>
  `in ${tokenCount(u.inputTokens)}, out ${tokenCount(u.outputTokens)}, cache read ${tokenCount(u.cacheReadTokens)}, cache write ${tokenCount(u.cacheWriteTokens)}`;

/** "$0.84 · 1.3M tokens · 23 turns · resumed": one run's usage in a line (settings). */
export function usageLine(u: RunUsage): string {
  const parts = [u.costUsd === null ? null : dollars(u.costUsd), `${tokenCount(tokensOf(u))} tokens`];
  if (u.turns !== null) parts.push(`${u.turns} turn${u.turns === 1 ? "" : "s"}`);
  if (u.resumed) parts.push("resumed");
  if (u.fromHandoff) parts.push("from a handoff");
  return parts.filter(Boolean).join(" · ");
}

/** "$3.20 · 4.8M tokens · 3 runs": what a task's runs cost, in a line (the task modal). */
export function spentLine(s: Spent): string {
  const runs = `${s.runs} run${s.runs === 1 ? "" : "s"}${s.resumed ? `, ${s.resumed} resumed` : ""}${s.fromHandoff ? `, ${s.fromHandoff} from handoffs` : ""}`;
  return [dollars(s.costUsd), `${tokenCount(tokensOf(s))} tokens`, runs].join(" · ");
}

/**
 * The first line of a handoff (COPL-243, board doc orchestration section
 * 3): a comment on a story that a lane run writes before it ends, which the
 * next session of that story, or of a story that depends on it, starts
 * from. The daemon finds it by this line, and its tests read it from here.
 */
export const HANDOFF_MARKER = "## Handoff";

/**
 * Whether a comment is a handoff: its first line, trimmed, is the marker,
 * the same rule the daemon's chain.rs reads it by. A handoff is for the next
 * run, not for people: it puts nothing in anyone's inbox, and the thread
 * shows it folded (COPL-275).
 */
export function isHandoff(text: string): boolean {
  return text.split("\n", 1)[0].trim() === HANDOFF_MARKER;
}

/** "stale" is never stored: it is a running run past its lease. */
export type RunStatus = "running" | "stale" | RunEnding;

/** How a run is named to people: "run 8f31". */
export function shortRunId(id: string): string {
  return id.replace(/-/g, "").slice(0, 4);
}

/** A stored status as it should be shown, given when the run was last heard from. */
export function runStatus(stored: "running" | RunEnding, lastSeenAt: string, kind: RunKind, now = Date.now()): RunStatus {
  return stored === "running" && Date.parse(lastSeenAt) + leaseFor(kind) < now ? "stale" : stored;
}

/**
 * Why POST /api/runs refused to start a run, as its 409's `code` says:
 * account_full, its account is at its cap (COPL-234); host_off, an agent's
 * run from a box its owner hasn't turned on, or from a launcher that named
 * no box (COPL-263).
 */
export const RUN_START_REFUSALS = ["account_full", "host_off"] as const;
export type RunStartRefusal = (typeof RUN_START_REFUSALS)[number];

/**
 * Why POST /api/tasks/:id/claim said no, as the `code` of its 409: the task
 * is closed, it is assigned to others and not the claimer, another run holds
 * a live claim on it, a task it depends on is still open (COPL-78), or
 * another run holds its parent story as a lane and so does its tasks itself
 * (COPL-235), or, claiming a story, another run holds one of its tasks
 * (COPL-289). A daemon tells them apart: "claimed" and "lane" pass when that
 * run ends, "waiting" when the tasks it waits on close, the first two do not.
 */
export const CLAIM_REFUSALS = ["closed", "assigned_elsewhere", "claimed", "waiting", "lane"] as const;
export type ClaimRefusal = (typeof CLAIM_REFUSALS)[number];

/**
 * Why POST /api/messages/:id/claim said no (COPL-124): another run holds a
 * live claim on the message ("claimed", which passes when that run ends or
 * its claim lapses), or its inbox item is read or dismissed already ("read":
 * it has been dealt with, and a read message is never claimed again).
 */
export const MESSAGE_CLAIM_REFUSALS = ["claimed", "read"] as const;
export type MessageClaimRefusal = (typeof MESSAGE_CLAIM_REFUSALS)[number];

/**
 * How a supervised run ended, as far as the tasks it held are concerned
 * (COPL-97): failed (the runtime or the agent said so), stale (nobody heard
 * from it for its lease: the launcher or the machine went away), cancelled
 * (a person stopped it) or interrupted (its launcher stopped it for its own
 * reasons, shutting down or reloading, and nobody decided against the work).
 */
export type RunDeath = "failed" | "stale" | "cancelled" | "interrupted";

/** How many dead runs in a row a task takes before it waits for a person instead of another run. */
export const STRIKES = 3;

/**
 * The stage category a task goes back to when the supervised run that held
 * it dies. `strikes` is how many runs in a row have now died on it, this one
 * included (strikesOf). A task a person stopped is parked; one interrupted
 * goes back to be picked up, and so does one whose run died, until the
 * third in a row, which waits for a person instead of looping.
 */
export function returnTo(death: RunDeath, strikes: number): "todo" | "backlog" | "blocked" {
  if (death === "cancelled") return "backlog";
  if (death === "interrupted") return "todo";
  return strikes >= STRIKES ? "blocked" : "todo";
}

/**
 * The runs that claimed a task since a person last touched it, newest first,
 * as stored: how many died in a row, counting back from the newest. A run
 * that completed, or was cancelled, ends the streak.
 */
export function strikesOf(endings: Array<"running" | RunEnding>): number {
  let n = 0;
  for (const e of endings) {
    if (e !== "failed") break;
    n++;
  }
  return n;
}
