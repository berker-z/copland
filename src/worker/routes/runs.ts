/* ============================================================================
   Runs and claims (migrations/0015_runs_claims.sql, 0018_interactive_runs.sql,
   docs/AGENT-IDENTITIES.md).
   ----------------------------------------------------------------------------
     POST   /api/runs               { client?, host?, account?, account_cap? } → { run, secret }
     GET    /api/runs/current       { run: { id, short, kind } | null }: this credential's run
     POST   /api/runs/current/news  { run, items }: what came in on its claimed tasks since it was last told
     GET    /api/runs/:id           the run, with what it has claimed
     POST   /api/runs/:id/finish    { status: completed | failed | cancelled, interrupted?, reason?, usage? }
     POST   /api/runs/:id/steps     { steps?, usage? }: what it is doing, live (COPL-278)
     GET    /api/tasks/:id/run      the run holding the task, with its steps, for its owner
     POST   /api/tasks/:id/claim    this run takes the task; the task, with work { role, integrate, rules } on a board with code (work.ts)
     DELETE /api/tasks/:id/claim    this run lets it go
     POST   /api/messages/:id/claim     this run takes the message (COPL-124)
     DELETE /api/messages/:id/claim     this run lets it go

   A run is started with a principal's own token, never a session: whoever
   launches the runtime (a daemon, a script) calls POST /api/runs and hands
   the runtime the secret, so the model never has to remember a run id. That
   secret is the run's credential (tokens.ts): the same principal and scope as
   the token that started it, and every call through it is the run's sign of
   life and lands in the history with the run. Starting a run is a write, so
   a read-only token cannot, and a run's own secret cannot start another.

   One lease length (RUN_LEASE_MS, domain/runs.ts): a run gone quiet reads as
   stale, and its claims lapse, when someone looks. The cron's sweep
   (deadRuns.ts) ends a quiet supervised run a few minutes later, so its
   tasks go back; an interactive one is only ever read as stale.

   That is a supervised run. A chat session (Claude Code, Codex in a
   terminal) has no launcher to start one, so a claim made with a token and
   no run's secret runs under the token's interactive run, made right there
   if it has none (repo/runs.ts interactiveRun). Every request with that
   token renews it, as every request with a secret renews its run; for
   Claude Code, a hook calling the MCP's `heartbeat` makes that every tool
   use. GET /api/runs/current is what heartbeat calls: it reads nothing,
   since the renewing happens in tokens.ts touchStatements for any request.

   Claiming is how a run takes work. It needs a run, the editor role, and a
   task that is open and either unassigned (the claimer takes it) or assigned
   to the claimer; one assigned to anyone else is refused. One live claim per
   task: another run's is refused until it lapses or its run ends, and then
   it is simply replaced. A claim moves the task to the board's first active
   stage unless it is in one already, and its parents follow in the same
   batch. The claim, the assignment, the move and the log go in one batch
   whose second statement fails unless this run holds the claim, so two runs
   racing for a task cannot both win. A refusal is a 409 whose `code` says
   why: closed, assigned_elsewhere, claimed, waiting or lane (domain/runs.ts).

   A story is a lane (COPL-235): the run that claims a story does its tasks,
   claiming them one at a time beside the story, so one run holds several
   claims. While a run holds a live claim on an open story, any other run
   claiming one of its tasks is refused with `lane`, and the other way
   round: while another run holds one of its open tasks, claiming the story
   is refused with `lane` too (COPL-289). Both are checked in the claim's
   own batch (laneGuardStatement, repo/runs.ts), so two runs taking a story
   and its task at once can't both win; a new parent or level on a task
   (routes/tasks.ts patchTask) carries the same guard. When the lane run
   dies, deadRuns.ts puts back what it held as for any run: the task it was
   on and the story go to todo, and the tasks it closed stay closed. Claiming
   again a task this run already holds, with nothing else to do, only
   renews it, like any request through the run: it logs nothing, bumps no
   version and tells nobody (COPL-207).

   A claim ends with its run (finish, or the principal paused, deleted or
   disabled), with an explicit release, when its task closes, is deleted or
   goes to a blocked stage, and when the claimer comes off the task's
   assignees (routes/tasks.ts).

   A run counts toward the first task it claims (runs.task_id, COPL-71),
   and its launcher reports what it cost with its finish (`usage`, taken
   once, even on a run the runtime already finished itself): a task sums
   its runs, a parent its subtree's (repo/tasks.ts).

   A supervised run that dies (failed, cancelled, or past its lease, which
   the cron's sweep ends as failed) puts the tasks it held back where the
   next run, or a person, will find them (deadRuns.ts, COPL-97).

   Messages are claimed the same way (migrations/0028_message_claims.sql),
   so two runs never handle one message: a run, the same lease and the same
   renewal, one live claim per message, another run's refused (409
   "claimed") until it lapses or its run ends, the same run's renewed, and
   the same guard against two racing. Only the message's recipient may
   claim it (anyone else gets the 404 a message that isn't there gets), and
   only while its inbox item is unread: marking it read or dismissing it
   releases the claim (routes/inbox.ts), and a read message is never
   claimed again (409 "read"), so a run that fetched the inbox before
   another run finished with a message cannot take it after. A claim ends
   with its run, its finish, or a release; a dead run's message is simply
   unclaimed and unread, there for the next run.
   ========================================================================== */

import { clientLabel } from "@/domain/clients";
import { keysIn } from "@/domain/github";
import { parseHostname } from "@/domain/hosts";
import {
  ACCOUNT_CAP_MAX,
  keepSteps,
  parseRunAccount,
  parseStep,
  STEP_TELL_MS,
  STEP_TOOL_MAX,
  STEPS_KEPT,
  RUN_ENDINGS,
  RUN_LEASE_MS,
  RUN_REASON_MAX,
  runReason,
  runUsage,
  shortAccount,
  shortRunId,
  type ClaimRefusal,
  type MessageClaimRefusal,
  type RunEnding,
  type RunKind,
  type RunStartRefusal,
} from "@/domain/runs";
import type { MessageClaimed, RunNews, RunNewsItem, RunStep, RunUsage, StartedRun, TaskClaim, TaskRun, Viewer } from "@/domain/types";
import { personOf } from "../access";
import type { Env } from "../env";
import { badRequest, conflict, forbidden, json, notFound, nowIso, readJson } from "../http";
import { claimedBy, deathOf, putBack } from "../deadRuns";
import type { Changes } from "../live";
import { boardAudience, bumped, bumpStatement, taskChange, versionOf } from "../repo/boards";
import { hostIsOn } from "./hosts";
import { releaseRunLocks } from "./mergeLock";
import {
  claimUntil,
  correctSweptStatement,
  finishRunStatements,
  findRun,
  interactiveRun,
  laneGuardStatement,
  LIVE_CLAIM,
  recordUsageStatement,
} from "../repo/runs";
import { bottomRank, eventStatement, findTask, listStages } from "../repo/tasks";
import { enterRun, mint, RUN_PREFIX } from "../tokens";
import { followStatements, requireAssignable, taskFor, taskIdOf, written } from "./tasks";
import { workFor } from "../work";

const NO_TOKEN =
  "Claiming is for a connection with a token (an assistant, or whatever launches one); in the app, assign yourself and move the task instead.";

/**
 * GET /api/runs/current: the run this credential works in, a run's secret's
 * or the token's interactive one, or null. From the resolved credential
 * alone, no query: the MCP's heartbeat calls it on every tool use, and the
 * request's own touch (tokens.ts) is what renews the run.
 */
export async function getCurrentRun(viewer: Viewer): Promise<Response> {
  const a = viewer.access;
  const id = a?.runId ?? a?.interactiveRunId ?? null;
  const kind: RunKind = a?.runId ? "supervised" : "interactive";
  return json({ run: id ? { id, short: shortRunId(id), kind } : null });
}

/**
 * POST /api/runs/current/news (COPL-139): the comments and mentions that
 * reached this principal's inbox, still unread, on the tasks this
 * credential's run holds a live claim on, since the run started or since it
 * was last told, whichever is later. Each is told once: heard_until moves
 * to the newest one. Only the run's own principal's inbox and only its own
 * claimed tasks, never another task's, an owner's or a message. The MCP's
 * heartbeat calls it from the Claude Code hook with the hook's event, so a
 * comment on a task reaches the run working on it at its next step; any
 * other runtime can call it the same way. The first call marks the run as
 * one that hears (heard_until set), which the task modal says to whoever
 * comments. A write only then, and when there is something to tell, so the
 * call per tool use is one indexed read. No run: { run: null, items: [] }.
 * `handoff` is Copland's own word, told once (COPL-264): the run's box was
 * turned off, so it hands off by `stopAt`, when its daemon stops it.
 */
export async function postRunNews(env: Env, viewer: Viewer): Promise<Response> {
  const a = viewer.access;
  const id = a?.runId ?? a?.interactiveRunId ?? null;
  if (!id) return json({ run: null, items: [] } satisfies RunNews);
  const db = env.DB;
  const run = await db
    .prepare(
      `SELECT kind, started_at, heard_until, host, handoff_asked_at, stop_at, handoff_told_at
         FROM runs WHERE id = ?1 AND user_id = ?2 AND status = 'running'`,
    )
    .bind(id, viewer.user.id)
    .first<{
      kind: RunKind;
      started_at: string;
      heard_until: string | null;
      host: string | null;
      handoff_asked_at: string | null;
      stop_at: string | null;
      handoff_told_at: string | null;
    }>();
  if (!run) return json({ run: null, items: [] } satisfies RunNews);
  const since = run.heard_until ?? run.started_at;
  const { results } = await db
    .prepare(
      `SELECT i.id, i.kind, b.key || '-' || t.number AS task, CASE WHEN cm.kind = 'drift' THEN 'copland' ELSE u.handle END AS by, i.via, cm.text, i.created_at AS at
         FROM inbox_items i
         JOIN task_claims c ON c.task_id = i.task_id AND c.run_id = ?2
         JOIN runs r ON r.id = c.run_id
         JOIN tasks t ON t.id = i.task_id JOIN boards b ON b.id = t.board_id
         JOIN users u ON u.id = i.actor_id
         JOIN comments cm ON cm.id = i.comment_id
        WHERE i.user_id = ?1 AND i.read_at IS NULL AND i.kind IN ('mentioned', 'commented')
          AND i.created_at > ?3 AND ${LIVE_CLAIM}
        ORDER BY i.created_at, i.id`,
    )
    .bind(viewer.user.id, id, since)
    .all<RunNewsItem>();
  const until = results.length ? results[results.length - 1].at : since;
  if (run.heard_until === null || until !== run.heard_until) {
    /* Never backwards: two steps asking at once both move it forward or leave it. */
    await db
      .prepare(`UPDATE runs SET heard_until = ?2 WHERE id = ?1 AND (heard_until IS NULL OR heard_until < ?2)`)
      .bind(id, until)
      .run();
  }
  /* Its box went off (COPL-264): told once, and only while the ask stands. */
  let handoff: RunNews["handoff"] = null;
  if (run.handoff_asked_at && run.stop_at && !run.handoff_told_at) {
    const told = await db
      .prepare(`UPDATE runs SET handoff_told_at = ?3 WHERE id = ?1 AND handoff_asked_at = ?2 AND handoff_told_at IS NULL`)
      .bind(id, run.handoff_asked_at, nowIso())
      .run();
    if (told.meta.changes) handoff = { host: run.host, askedAt: run.handoff_asked_at, stopAt: run.stop_at };
  }
  return json({ run: { id, short: shortRunId(id), kind: run.kind }, items: results, handoff } satisfies RunNews);
}

/**
 * The live runs on an account of an owner, given the numbers of the
 * statement's parameters for them: the owner's own runs and their agents',
 * running and heard from within the lease (COPL-234). An account is one
 * person's, so nobody else's runs count.
 */
const accountRuns = (account: number, since: number, owner: number) => `runs r JOIN users u ON u.id = r.user_id
   WHERE r.account = ?${account} AND r.status = 'running' AND r.kind = 'supervised' AND r.last_seen_at > ?${since}
     AND coalesce(u.owner_id, u.id) = ?${owner}`;

/**
 * POST /api/runs { client?, host?, account?, account_cap?, steps? }: a new run of
 * the token's principal, and its secret, once. `host` is the machine its
 * launcher starts it on (COPL-135), a hostname as PUT /api/hosts/self takes
 * it, shown on the run. `account` is the runtime account it runs on, as the
 * daemon hashed it (COPL-234), and `account_cap` the most runs the daemon
 * lets go at once on it: with a cap, the run is refused (409 account_full,
 * saying how many are going and where) while the owner's live runs on that
 * account, across the person and all their agents and machines, are at it.
 * An agent's run is refused (409 host_off) unless `host` names the box its
 * owner turned on (COPL-263, routes/hosts.ts). `steps: false` says its
 * runtime can't report steps (COPL-312), so having sent none is no sign
 * it is stuck.
 */
export async function postRun(request: Request, env: Env, viewer: Viewer, changes: Changes): Promise<Response> {
  const access = viewer.access;
  if (!access) throw forbidden("A run is started with an API token, not from the app");
  if (access.runId) throw forbidden("This is a run's own credential; start a new run with the token itself");
  const body = await readJson(request);
  if (body.client !== undefined && (typeof body.client !== "string" || body.client.length > 60)) {
    throw badRequest("`client` must be a string of at most 60 characters");
  }
  const client = typeof body.client === "string" && body.client.trim() ? body.client.trim() : null;
  const host = body.host === undefined || body.host === null ? null : parseHostname(body.host);
  if (host === null && body.host !== undefined && body.host !== null) {
    throw badRequest("`host` must be a hostname: 1 to 253 of letters, digits, `.`, `-` and `_`, starting with a letter or digit");
  }
  const account = body.account === undefined || body.account === null ? null : parseRunAccount(body.account);
  if (account === null && body.account !== undefined && body.account !== null) {
    throw badRequest("`account` must be 1 to 64 of letters, digits, `:`, `.`, `_` and `-`, starting with a letter or digit");
  }
  const cap = body.account_cap ?? null;
  if (cap !== null && (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1 || cap > ACCOUNT_CAP_MAX)) {
    throw badRequest(`\`account_cap\` must be a whole number from 1 to ${ACCOUNT_CAP_MAX}`);
  }
  if (cap !== null && account === null) throw badRequest("`account_cap` caps an `account`; send the account with it");
  if (body.steps !== undefined && typeof body.steps !== "boolean") throw badRequest("`steps` must be true or false");
  const noSteps = body.steps === false ? 1 : 0;
  const { secret, hash } = await mint(RUN_PREFIX);
  const id = crypto.randomUUID();
  const live = new Date(Date.now() - RUN_LEASE_MS).toISOString();
  const owner = personOf(viewer);
  /* Admission is one statement (COPL-288): the account's count and, for an agent, whether the box it
     names is on (COPL-263; a launcher that names none is too old to say), so two daemons racing for
     the last slot can't both get it, and a box switched off while a start is on its way can't let a
     run in that the switch's handoff ask (putAgentHost) missed. A run the switch comes after is one it asks. */
  const inserted = await env.DB.prepare(
    `INSERT INTO runs (id, user_id, token_id, token_hash, client, host, account, no_steps)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?12
      WHERE (?11 = 0 OR EXISTS (SELECT 1 FROM agent_hosts WHERE user_id = ?2 AND hostname = ?6 AND enabled = 1))
        AND (?8 IS NULL OR (SELECT count(*) FROM ${accountRuns(7, 9, 10)}) < ?8)`,
  )
    .bind(id, viewer.user.id, access.tokenId, hash, client, host, account, cap, live, owner, viewer.agent ? 1 : 0, noSteps)
    .run();
  if (!inserted.meta.changes) {
    const hostOff = (): never => {
      throw conflict(
        host
          ? `${host} is off for @${viewer.user.handle}: its owner turns on the box that runs it, on /wired`
          : `@${viewer.user.handle} runs only on the box its owner turned on, and this launcher named none: update it`,
        "host_off" satisfies RunStartRefusal,
      );
    };
    /* Which of the two refused it, read after: the box first, as before (COPL-263). */
    if (viewer.agent && !(await hostIsOn(env.DB, viewer.user.id, host))) hostOff();
    const { results } = await env.DB.prepare(`SELECT r.host FROM ${accountRuns(1, 2, 3)}`)
      .bind(account, live, owner)
      .all<{ host: string | null }>();
    /* Neither stands any more (the box came back on, or a slot freed): it was the box, if an agent's. */
    if (viewer.agent && (cap === null || results.length < cap)) hostOff();
    const hosts = [...new Set(results.map((r) => r.host ?? "a host it didn't name"))];
    throw conflict(
      `${results.length} run${results.length === 1 ? "" : "s"} going on account ${shortAccount(account!)} (${hosts.join(", ") || "none named"}), at its cap of ${cap}; start it once one ends`,
      "account_full" satisfies RunStartRefusal,
    );
  }
  /* An agent's runs show on its owner's settings page. */
  if (viewer.agent) changes.notify([personOf(viewer)], "agents");
  const run = await findRun(env.DB, id);
  if (!run) throw new Error("Run insert reported success but no row");
  const { userId: _userId, ...shown } = run;
  return json({ run: shown, secret } satisfies StartedRun, { status: 201 });
}

/**
 * A run of the viewer's own, or a 404: nobody else's runs are reachable
 * here, and through a run's secret no run but that one (COPL-290), so a
 * run can't finish or speak for another run of its principal. The token
 * that starts runs (the launcher) reaches all of the principal's.
 */
async function ownRun(db: D1Database, viewer: Viewer, id: string) {
  const own = viewer.access?.runId;
  const run = await findRun(db, id);
  if (!run || run.userId !== viewer.user.id || (own && run.id !== own)) throw notFound("No such run");
  return run;
}

/** GET /api/runs/:id. Like any call through the run, also a sign of life. */
export async function getRun(env: Env, viewer: Viewer, id: string): Promise<Response> {
  const { userId: _userId, ...run } = await ownRun(env.DB, viewer, id);
  return json(run);
}

/**
 * POST /api/runs/:id/steps { steps?, usage? } (COPL-278): what the run is
 * doing, from its launcher, which reads its runtime's output as it streams,
 * or from its heartbeat. Each step is { tool, target?, at? } (parseStep in
 * domain/runs.ts): the tool and what on, never output or contents. The run
 * keeps its newest STEPS_KEPT and the newest as its current step; `usage`
 * is what it has cost so far (a finish's usage, cumulative), kept as its
 * live usage until the finish's own. Only the run itself, through its own
 * principal, and only while it is running; one that has ended answers 409.
 * Like any call through the run it is also its keepalive. A step is no
 * board's news: it tells only its owner's tabs (the run's person, or the
 * agent's owner), on the `runs` topic, and at most once every STEP_TELL_MS
 * per run, so a run in a burst of tool calls costs its owner one refetch a
 * few seconds. Answers with the run.
 */
export async function postRunSteps(request: Request, env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const body = await readJson(request);
  if (Object.keys(body).some((k) => k !== "steps" && k !== "usage")) throw badRequest("Send `steps` and `usage`, nothing else");
  const now = nowIso();
  const sent = body.steps ?? [];
  if (!Array.isArray(sent) || sent.length > STEPS_KEPT) throw badRequest(`\`steps\` must be a list of at most ${STEPS_KEPT} steps`);
  const steps = sent.map((s) => parseStep(s, now));
  if (steps.some((s) => s === undefined)) {
    throw badRequest(`each step must be { tool, target?, at? }: tool 1 to ${STEP_TOOL_MAX} of letters, digits, \`_\`, \`-\`, \`.\` and \`:\`; target a string; at an ISO time`);
  }
  const usage = runUsage(body.usage);
  if (usage === undefined) {
    throw badRequest("`usage` must be { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd?, turns?, durationMs? }: what the run has cost so far");
  }
  const run = await ownRun(db, viewer, id);
  if (run.status !== "running" && run.status !== "stale") throw conflict(`Run ${run.short} has ended; its steps are over`);
  const kept = keepSteps(run.steps, steps as RunStep[]);
  const step = kept.at(-1) ?? null;
  const told = new Date(Date.now() - STEP_TELL_MS).toISOString();
  const written = await db
    .prepare(
      `UPDATE runs SET steps = ?2, step_tool = ?3, step_target = ?4, step_at = ?5, live_usage = coalesce(?6, live_usage),
              steps_told_at = CASE WHEN steps_told_at IS NULL OR steps_told_at <= ?7 THEN ?8 ELSE steps_told_at END
        WHERE id = ?1 AND status = 'running' RETURNING steps_told_at`,
    )
    .bind(id, JSON.stringify(kept), step?.tool ?? null, step?.target ?? null, step?.at ?? null, usage ? JSON.stringify(usage) : null, told, now)
    .first<{ steps_told_at: string }>();
  if (!written) throw conflict(`Run ${run.short} has ended; its steps are over`);
  if (written.steps_told_at === now && (steps.length || usage)) changes.notify([personOf(viewer)], "runs");
  const { userId: _userId, ...shown } = await ownRun(db, viewer, id);
  return json(shown);
}

/**
 * GET /api/tasks/:id/run (COPL-278): the run holding the task right now,
 * with its steps, for the task modal. Anyone on the board may ask, but only
 * the run's own principal and, for an agent's run, its owner get it: what an
 * agent is doing step by step is its owner's to watch, like its runs in
 * settings. Anyone else, or a task no live run holds, gets { run: null }.
 */
export async function getTaskRun(env: Env, viewer: Viewer, id: string): Promise<Response> {
  const db = env.DB;
  const { task } = await taskFor(env, viewer, await taskIdOf(env, id), "viewer");
  const me = personOf(viewer);
  const held = await db
    .prepare(
      `SELECT c.run_id FROM task_claims c JOIN runs r ON r.id = c.run_id JOIN users u ON u.id = r.user_id
        WHERE c.task_id = ?1 AND ${LIVE_CLAIM} AND (u.id = ?2 OR u.owner_id = ?3)`,
    )
    .bind(task.id, viewer.user.id, me)
    .first<{ run_id: string }>();
  const run = held ? await findRun(db, held.run_id) : null;
  if (!run) return json({ run: null } satisfies TaskRun);
  const { id: runId, short, kind, client, host, startedAt, lastSeenAt, step, steps, stepsReported, stuck, liveUsage } = run;
  return json({ run: { id: runId, short, kind, client, host, startedAt, lastSeenAt, step, steps, stepsReported, stuck, liveUsage } } satisfies TaskRun);
}

/**
 * POST /api/runs/:id/finish { status, interrupted?, reason?, usage? }: the run is
 * over, its claims are released, and its secret stops working. A supervised
 * run that did not complete puts back the tasks it held (deadRuns.ts):
 * `interrupted` says a cancel was its launcher's own (shutting down,
 * reloading, a runtime that couldn't start), not a person stopping the work.
 * `reason` is how it ended in one short line (COPL-136: "exit 1 after
 * 3.8s"), kept on the run and said in the history of a task it puts back;
 * never a log's contents. Finishing one already over changes nothing and
 * answers with it as it is, so a retry is harmless, with one exception: a
 * run the cron's sweep ended as stale takes the first finish that lands
 * after, its launcher's word on how it really ended (COPL-148: Copland was
 * down, not the run). That finish puts nothing back; the sweep already did.
 * `usage` is what the run cost, read from its runtime (COPL-71, runUsage in
 * domain/runs.ts): kept from the first finish that sends it, even one that
 * comes after the run is over (its runtime called finish_run first).
 * `handoff: true` (COPL-241, only with completed) says the run ended its
 * session on purpose, after writing a handoff on its story, so that a fresh
 * one carries on: kept on the run as handedOff when this finish is the one
 * that ends it. Otherwise it finishes like any completed run: claims go,
 * tasks stay where they are, and nothing is put back or counted a strike.
 * Except when its box was turned off (COPL-264, handoffAskedAt): no fresh
 * session follows on that box, so what it held goes back to todo as for an
 * interrupted run, no strike, where the box that is on picks it up.
 */
export async function postRunFinish(request: Request, env: Env, viewer: Viewer, id: string, changes: Changes) {
  const db = env.DB;
  const body = await readJson(request);
  if (!(RUN_ENDINGS as readonly unknown[]).includes(body.status)) {
    throw badRequest(`\`status\` must be one of ${RUN_ENDINGS.join(", ")}`);
  }
  if (body.interrupted !== undefined && typeof body.interrupted !== "boolean") throw badRequest("`interrupted` must be a boolean");
  if (body.handoff !== undefined && typeof body.handoff !== "boolean") throw badRequest("`handoff` must be a boolean");
  /* A handoff is a run that ended well on purpose, so a fresh session carries on (COPL-241): only ever completed. */
  if (body.handoff === true && body.status !== "completed") throw badRequest("`handoff` goes only with `status: completed`: a handoff is a run ending well");
  const reason = runReason(body.reason);
  if (reason === undefined) throw badRequest(`\`reason\` must be a string of at most ${RUN_REASON_MAX} characters`);
  const usage = runUsage(body.usage);
  if (usage === undefined) {
    throw badRequest(
      "`usage` must be { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd?, turns?, durationMs?, resumed?, fromHandoff? }: whole numbers of at least 0, a cost in dollars, resumed and fromHandoff booleans",
    );
  }
  const started = await ownRun(db, viewer, id);
  const held = await claimedBy(db, id);
  const { results: claimed } = await db
    .prepare(
      `SELECT t.board_id, t.id FROM task_claims c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = c.task_id
        WHERE c.run_id = ?1 AND ${LIVE_CLAIM}`,
    )
    .bind(id)
    .all<{ board_id: string; id: string }>();
  const boards = [...new Set(claimed.map((c) => c.board_id))];
  const [ended, , , corrected, ...versions] = await db.batch([
    ...finishRunStatements(db, id, body.status as RunEnding, reason, body.handoff === true),
    correctSweptStatement(db, id, body.status as RunEnding, reason),
    ...boards.map((b) => bumpStatement(db, b)),
  ]);
  if (corrected.meta.changes) {
    console.log(`run ${shortRunId(id)}: its launcher's ${body.status} replaces the sweep's failed`);
  }
  const death = deathOf(body.status as RunEnding, body.interrupted === true);
  if (ended.meta.changes && started.kind === "supervised" && death) {
    await putBack(env, { id, userId: started.userId }, death, held, changes, reason);
  } else if (ended.meta.changes && started.kind === "supervised" && body.handoff === true && started.handoffAskedAt) {
    /* Handed off because its box went off (COPL-264): no fresh session follows on that box, so what it
       held goes back to todo, no strike, for the box that is on to pick up from the handoff. */
    await putBack(env, { id, userId: started.userId }, "interrupted", held, changes, reason ?? "its box was turned off");
  }
  /* The tasks it held lose their claim. */
  for (const [i, b] of boards.entries()) {
    const tasks = claimed.filter((c) => c.board_id === b).map((c) => c.id);
    changes.board(await boardAudience(db, b), await taskChange(db, b, versionOf(versions[i]), tasks));
  }
  if (usage) await recordUsage(db, id, usage, changes);
  /* A merge lock it held goes with it, and the next in line hears its turn has come (COPL-230). */
  if (ended.meta.changes) await releaseRunLocks(db, changes, id);
  if (viewer.agent) changes.notify([personOf(viewer)], "agents");
  const { userId: _userId, ...run } = await ownRun(db, viewer, id);
  return json(run);
}

/**
 * A finish's usage on its run (COPL-71), the first one sent, whether or not
 * this finish was the one that ended it. The run's task, and every task
 * above it, now cost more: their board hears it.
 */
async function recordUsage(db: D1Database, runId: string, usage: RunUsage, changes: Changes) {
  const recorded = await recordUsageStatement(db, runId, usage).run();
  if (!recorded.meta.changes) return;
  const task = await db
    .prepare(`SELECT t.id, t.board_id, t.parent_id FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = ?1 AND t.deleted_at IS NULL`)
    .bind(runId)
    .first<{ id: string; board_id: string; parent_id: string | null }>();
  if (!task) return;
  const [bump] = await db.batch([bumpStatement(db, task.board_id)]);
  changes.board(await boardAudience(db, task.board_id), await taskChange(db, task.board_id, versionOf(bump), [task.id], [], [task.parent_id]));
}

interface ClaimRow {
  run_id: string;
  user_id: string;
  claimed_until: string;
  handle: string;
  kind: RunKind | null;
  client: string | null;
  live: number;
}

async function currentClaim(db: D1Database, taskId: string): Promise<ClaimRow | null> {
  return db
    .prepare(
      `SELECT c.run_id, c.user_id, c.claimed_until, u.handle, r.kind, r.client,
              (SELECT count(*) FROM runs r WHERE r.id = c.run_id AND ${LIVE_CLAIM}) AS live
         FROM task_claims c JOIN users u ON u.id = c.user_id LEFT JOIN runs r ON r.id = c.run_id
        WHERE c.task_id = ?1`,
    )
    .bind(taskId)
    .first<ClaimRow>();
}

/** A claim refused, with the reason a program reads (domain/runs.ts CLAIM_REFUSALS). */
const refused = (message: string, code: ClaimRefusal) => conflict(message, code);

const heldBy = (c: ClaimRow) =>
  c.kind === "interactive"
    ? `@${c.handle}'s interactive session${c.client ? ` in ${clientLabel(c.client)}` : ""} (run ${shortRunId(c.run_id)}), until ${c.claimed_until}`
    : `@${c.handle}'s run ${shortRunId(c.run_id)}, until ${c.claimed_until}`;

/**
 * Why this run's claim on the task would split a lane (COPL-235, COPL-289),
 * or null: its open story is held by another run, or it is an open story
 * one of whose open tasks another run holds. Live claims only, so a lapsed
 * claim or an ended run never stands in the way. Read from the database as
 * it is now, the task's parent and level included, so it serves as the
 * reason after the batch's guard (laneGuardStatement) refused one.
 */
async function laneSplit(db: D1Database, boardKey: string, task: { id: string; key: string }, runId: string | null): Promise<string | null> {
  const lane = await db
    .prepare(
      `SELECT p.number, c.run_id, c.user_id, c.claimed_until, u.handle, r.kind, r.client, 1 AS live
         FROM tasks k JOIN tasks p ON p.id = k.parent_id
         JOIN task_claims c ON c.task_id = p.id JOIN runs r ON r.id = c.run_id JOIN users u ON u.id = c.user_id
        WHERE k.id = ?1 AND p.level = 'story' AND p.deleted_at IS NULL AND p.completed_at IS NULL AND ${LIVE_CLAIM}
          AND c.run_id IS NOT ?2`,
    )
    .bind(task.id, runId)
    .first<ClaimRow & { number: number }>();
  if (lane) return `${task.key} is part of story ${boardKey}-${lane.number}, which ${heldBy(lane)} holds as a lane; its tasks are that run's`;
  const child = await db
    .prepare(
      `SELECT k.number, c.run_id, c.user_id, c.claimed_until, u.handle, r.kind, r.client, 1 AS live
         FROM tasks s JOIN tasks k ON k.parent_id = s.id
         JOIN task_claims c ON c.task_id = k.id JOIN runs r ON r.id = c.run_id JOIN users u ON u.id = c.user_id
        WHERE s.id = ?1 AND s.level = 'story' AND s.deleted_at IS NULL AND s.completed_at IS NULL
          AND k.deleted_at IS NULL AND k.completed_at IS NULL AND ${LIVE_CLAIM} AND c.run_id IS NOT ?2
        ORDER BY k.number LIMIT 1`,
    )
    .bind(task.id, runId)
    .first<ClaimRow & { number: number }>();
  if (child) {
    return `${task.key} is a story, and its task ${boardKey}-${child.number} is claimed by ${heldBy(child)}; a story's tasks are its lane's, so take the story once that claim ends`;
  }
  return null;
}

/** POST /api/tasks/:id/claim. See the header for every rule. */
export async function postClaim(env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const access = viewer.access;
  if (!access) throw forbidden(NO_TOKEN);
  /* A run's secret claims for its run; a token for its interactive run, made below if it has none yet. */
  const kind: RunKind = access.runId ? "supervised" : "interactive";
  let runId = access.runId ?? access.interactiveRunId;
  const { task, board } = await taskFor(env, viewer, id, "editor");
  const me = viewer.user.id;
  const stages = await listStages(db, board.id);
  const stage = stages.find((s) => s.id === task.stageId);
  if (task.completedAt !== null || stage?.category === "done" || stage?.category === "cancelled") {
    throw refused(`${task.key} is closed; move it back to an open stage before claiming it`, "closed");
  }
  /* Work that builds on other work starts once that work is done (or dropped): for a coding task, merged. */
  const { results: waiting } = await db
    .prepare(
      `SELECT t.number, t.parent_id,
              (SELECT json_group_array(k.name) FROM task_code k WHERE k.task_id = t.id AND k.kind = 'branch' AND k.state = 'open') AS branches
         FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_id
        WHERE d.task_id = ?1 AND t.deleted_at IS NULL AND t.completed_at IS NULL ORDER BY t.number`,
    )
    .bind(task.id)
    .all<{ number: number; parent_id: string | null; branches: string }>();
  /* Except in a lane (COPL-271): the supervised run holding the story may take its next card once
     the cards it waits on, siblings, have commits pushed on the story's one branch (a branch named
     with the story's key that names them in its commits, routes/github.ts onPush), not merged yet. */
  if (waiting.length && kind === "supervised" && runId && task.parentId && waiting.every((w) => w.parent_id === task.parentId)) {
    const story = await db
      .prepare(
        `SELECT p.number FROM tasks p JOIN task_claims c ON c.task_id = p.id JOIN runs r ON r.id = c.run_id
          WHERE p.id = ?1 AND p.level = 'story' AND p.deleted_at IS NULL AND p.completed_at IS NULL AND c.run_id = ?2 AND ${LIVE_CLAIM}`,
      )
      .bind(task.parentId, runId)
      .first<{ number: number }>();
    const onStory = (w: { branches: string }) =>
      (JSON.parse(w.branches) as string[]).some((name) => keysIn(board.key, name).includes(story!.number));
    if (story && waiting.every(onStory)) waiting.length = 0;
  }
  if (waiting.length) {
    const keys = waiting.map((w) => `${board.key}-${w.number}`).join(", ");
    throw refused(`${task.key} waits on ${keys}, which ${waiting.length === 1 ? "isn't" : "aren't"} done yet; claim it once ${waiting.length === 1 ? "it is" : "they are"}`, "waiting");
  }
  if (task.assigneeIds.length > 0 && !task.assigneeIds.includes(me)) {
    const { results } = await db
      .prepare(`SELECT handle FROM users WHERE id IN (${task.assigneeIds.map((_, i) => `?${i + 1}`).join(",")})`)
      .bind(...task.assigneeIds)
      .all<{ handle: string }>();
    throw refused(
      `${task.key} is assigned to ${results.map((r) => `@${r.handle}`).join(", ")}, not you; only an assignee, or anyone on an unassigned task, can claim it`,
      "assigned_elsewhere",
    );
  }
  /* A story's tasks are done by the run that holds the story, its lane, and nobody else while it does. */
  const split = await laneSplit(db, board.key, task, runId ?? null);
  if (split) throw refused(split, "lane");
  const existing = await currentClaim(db, task.id);
  if (existing?.live && existing.run_id !== runId) throw refused(`${task.key} is already claimed by ${heldBy(existing)}`, "claimed");

  const assigning = task.assigneeIds.length === 0;
  if (assigning) await requireAssignable(db, viewer, board.id, [me]);
  if (!runId) {
    runId = await interactiveRun(db, me, access);
    /* What this request writes from here on carries the new run, as it would have had it existed already. */
    enterRun(runId);
  }
  /* Under way: the first active stage, unless it is in one already, or the board has none. */
  const active = stage?.category === "active" ? undefined : stages.find((s) => s.category === "active");
  const rank = active ? await bottomRank(db, active.id) : task.rank;
  const now = nowIso();
  const fresh = !existing?.live;

  const follow = active
    ? await followStatements(db, viewer, board, stages, task, { stageId: active.id }, [task.parentId])
    : { statements: [], moved: [] };
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  if (active) {
    Object.assign(before, { stageId: task.stageId, rank: task.rank });
    Object.assign(after, { stageId: active.id, rank });
  }
  if (assigning) {
    before.assigneeIds = [];
    after.assigneeIds = [me];
  }

  /* Renewing a claim we already hold, with nothing else changing, is not news: no event, no version, nobody told (COPL-207). */
  const news = fresh || !!active || assigning;
  let version: number | undefined;
  try {
    const statements = [
      /* Take it: new, or replacing a claim that lapsed or whose run ended, or renewing our own. */
      db
        .prepare(
          `INSERT INTO task_claims (task_id, run_id, user_id, claimed_at, claimed_until) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (task_id) DO UPDATE SET
             claimed_at = CASE WHEN task_claims.run_id = excluded.run_id THEN task_claims.claimed_at ELSE excluded.claimed_at END,
             run_id = excluded.run_id, user_id = excluded.user_id, claimed_until = excluded.claimed_until
           WHERE task_claims.run_id = excluded.run_id OR task_claims.claimed_until <= ?4
              OR NOT EXISTS (SELECT 1 FROM runs WHERE id = task_claims.run_id AND status = 'running')`,
        )
        .bind(task.id, runId, me, now, claimUntil(kind)),
      /* The guard: unless this run now holds the claim, insert a row that breaks
         NOT NULL, which fails the batch and undoes all of it. That is what keeps
         two runs racing for one task from both winning. */
      db
        .prepare(
          `INSERT INTO task_claims (task_id, run_id, user_id, claimed_until)
           SELECT ?1, NULL, NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM task_claims WHERE task_id = ?1 AND run_id = ?2)`,
        )
        .bind(task.id, runId),
      ...(assigning ? [db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?1, ?2)`).bind(task.id, me)] : []),
      /* The run's first task is the one its cost counts toward (COPL-71). */
      db.prepare(`UPDATE runs SET task_id = ?2 WHERE id = ?1 AND task_id IS NULL`).bind(runId, task.id),
      ...(active
        ? [
            db
              .prepare(`UPDATE tasks SET stage_id = ?2, rank = ?3, updated_at = ?4 WHERE id = ?1`)
              .bind(task.id, active.id, rank, now),
          ]
        : []),
      ...(news ? [eventStatement(db, { boardId: board.id, taskId: task.id, actorId: me, kind: "task.claimed", before, after })] : []),
      ...follow.statements,
      /* The lane's guard (COPL-289): the read above is a courtesy; this is the check, at the write,
         so a story and its task claimed at once by two runs, either way round, can't both stand. */
      laneGuardStatement(db, task.id),
    ];
    if (news) version = await bumped(db, board.id, statements);
    else await db.batch(statements);
  } catch (error) {
    const held = await currentClaim(db, task.id);
    if (held?.live && held.run_id !== runId) throw refused(`${task.key} was just claimed by ${heldBy(held)}`, "claimed");
    const split = await laneSplit(db, board.key, task, runId ?? null);
    if (split) throw refused(split, "lane");
    throw error;
  }

  if (news) {
    const change = await taskChange(db, board.id, version, [task.id, task.parentId, ...follow.moved.map((m) => m.id)]);
    changes.board(await boardAudience(db, board.id), change);
  }
  /* The rules for the kind of work it is (COPL-305, work.ts): the claim is where a run starts. */
  const work = await workFor(db, task, board.key, me, kind);
  const body = written(await findTask(db, task.id), follow.moved);
  return json(body && work ? { ...body, work } : body);
}

/**
 * DELETE /api/tasks/:id/claim: let it go. The claim must be the viewer's
 * own: through a run's secret, that run's own claim and no other run's
 * (COPL-290), so one run of a principal never lets go of what another of
 * its runs holds; through the principal's token or the app, any claim of
 * the principal's, which is how a person or the launcher steps in. The task
 * keeps its stage and its assignees, only the claim ends.
 */
export async function deleteClaim(env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const { task, board } = await taskFor(env, viewer, id, "editor");
  const own = viewer.access?.runId ?? null;
  const mine = `task_id = ?2 AND user_id = ?3 AND (?4 IS NULL OR run_id = ?4)`;
  const [bump, result] = await db.batch([
    /* Bumped only when there is a claim to let go, so a refusal leaves no gap in the board's versions. */
    db
      .prepare(`UPDATE boards SET version = version + 1 WHERE id = ?1 AND EXISTS (SELECT 1 FROM task_claims WHERE ${mine}) RETURNING version`)
      .bind(board.id, task.id, viewer.user.id, own),
    /* ?1 unused, so both statements read the same numbers. */
    db.prepare(`DELETE FROM task_claims WHERE ?1 IS NOT NULL AND ${mine}`).bind(board.id, task.id, viewer.user.id, own),
  ]);
  if (result.meta.changes === 0) {
    throw notFound(own ? `This run holds no claim on ${task.key}; a claim is let go by the run that holds it` : `You hold no claim on ${task.key}`);
  }
  changes.board(await boardAudience(db, board.id), await taskChange(db, board.id, versionOf(bump), [task.id]));
  return json(await findTask(db, task.id));
}

/* ------------------------------------------------------------- messages -- */

interface MessageRow {
  id: string;
  /** Unread in the recipient's inbox; 0 once read or dismissed. */
  unread: number;
}

/** The viewer's message by id, or the 404 that anyone else's, or one that isn't there, gets. */
async function ownMessage(db: D1Database, viewer: Viewer, id: string): Promise<MessageRow> {
  const row = await db
    .prepare(
      `SELECT m.id, EXISTS (SELECT 1 FROM inbox_items i WHERE i.message_id = m.id AND i.user_id = m.recipient_id AND i.read_at IS NULL) AS unread
         FROM messages m WHERE m.id = ?1 AND m.recipient_id = ?2`,
    )
    .bind(id, viewer.user.id)
    .first<MessageRow>();
  if (!row) throw notFound("No message of yours has that id");
  return row;
}

async function currentMessageClaim(db: D1Database, messageId: string): Promise<ClaimRow | null> {
  return db
    .prepare(
      `SELECT c.run_id, c.user_id, c.claimed_until, u.handle, r.kind, r.client,
              (SELECT count(*) FROM runs r WHERE r.id = c.run_id AND ${LIVE_CLAIM}) AS live
         FROM message_claims c JOIN users u ON u.id = c.user_id LEFT JOIN runs r ON r.id = c.run_id
        WHERE c.message_id = ?1`,
    )
    .bind(messageId)
    .first<ClaimRow>();
}

const messageRefused = (message: string, code: MessageClaimRefusal) => conflict(message, code);
const READ = "That message is read or dismissed already: it has been dealt with, and is not claimed again";

/** POST /api/messages/:id/claim. See the header for every rule. */
export async function postMessageClaim(env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const access = viewer.access;
  if (!access) throw forbidden("Claiming a message is for a connection with a token (an assistant, or whatever launches one)");
  const kind: RunKind = access.runId ? "supervised" : "interactive";
  let runId = access.runId ?? access.interactiveRunId;
  const message = await ownMessage(db, viewer, id);
  const existing = await currentMessageClaim(db, message.id);
  if (existing?.live && existing.run_id !== runId) throw messageRefused(`That message is already claimed by ${heldBy(existing)}`, "claimed");
  if (!message.unread) throw messageRefused(READ, "read");
  const me = viewer.user.id;
  if (!runId) {
    runId = await interactiveRun(db, me, access);
    enterRun(runId);
  }
  const now = nowIso();
  try {
    await db.batch([
      /* Take it: new, or replacing a claim that lapsed or whose run ended, or renewing our own. */
      db
        .prepare(
          `INSERT INTO message_claims (message_id, run_id, user_id, claimed_at, claimed_until) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (message_id) DO UPDATE SET
             claimed_at = CASE WHEN message_claims.run_id = excluded.run_id THEN message_claims.claimed_at ELSE excluded.claimed_at END,
             run_id = excluded.run_id, user_id = excluded.user_id, claimed_until = excluded.claimed_until
           WHERE message_claims.run_id = excluded.run_id OR message_claims.claimed_until <= ?4
              OR NOT EXISTS (SELECT 1 FROM runs WHERE id = message_claims.run_id AND status = 'running')`,
        )
        .bind(message.id, runId, me, now, claimUntil(kind)),
      /* The guard, as for a task: unless this run now holds the claim, and the
         message is still unread (a mark_read may have landed since we looked),
         break NOT NULL and fail the batch. */
      db
        .prepare(
          `INSERT INTO message_claims (message_id, run_id, user_id, claimed_until)
           SELECT ?1, NULL, NULL, NULL
            WHERE NOT EXISTS (SELECT 1 FROM message_claims WHERE message_id = ?1 AND run_id = ?2)
               OR NOT EXISTS (SELECT 1 FROM inbox_items WHERE message_id = ?1 AND user_id = ?3 AND read_at IS NULL)`,
        )
        .bind(message.id, runId, me),
    ]);
  } catch (error) {
    const held = await currentMessageClaim(db, message.id);
    if (held?.live && held.run_id !== runId) throw messageRefused(`That message was just claimed by ${heldBy(held)}`, "claimed");
    if (!(await ownMessage(db, viewer, id)).unread) throw messageRefused(READ, "read");
    throw error;
  }
  const held = await currentMessageClaim(db, message.id);
  if (!held) throw new Error("Message claim reported success but no row");
  changes.notify([me], "inbox");
  const claim: TaskClaim = {
    userId: held.user_id,
    runId: held.run_id,
    run: shortRunId(held.run_id),
    kind: held.kind ?? kind,
    client: held.client ? clientLabel(held.client) : null,
    until: held.claimed_until,
  };
  return json({ messageId: message.id, claim } satisfies MessageClaimed);
}

/**
 * DELETE /api/messages/:id/claim: let it go, unread, for another run to
 * take. The claim must be the viewer's own (any credential of theirs).
 */
export async function deleteMessageClaim(env: Env, viewer: Viewer, id: string, changes: Changes): Promise<Response> {
  const db = env.DB;
  const message = await ownMessage(db, viewer, id);
  /* A run's secret lets go only of its own run's claim (COPL-290), as with a task's. */
  const own = viewer.access?.runId ?? null;
  const result = await db
    .prepare(`DELETE FROM message_claims WHERE message_id = ?1 AND user_id = ?2 AND (?3 IS NULL OR run_id = ?3)`)
    .bind(message.id, viewer.user.id, own)
    .run();
  if (result.meta.changes === 0) throw notFound(own ? "This run holds no claim on that message" : "You hold no claim on that message");
  changes.notify([viewer.user.id], "inbox");
  return json({ messageId: message.id, claim: null });
}
