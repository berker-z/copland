/* ============================================================================
   GitHub on boards (COPL-73, decided in COPL-76; docs/GITHUB.md).
   ----------------------------------------------------------------------------
   The instance has at most one GitHub App (githubApp.ts), which an admin
   makes from settings › instance › github and installs on the repos it
   should see. An instance admin who owns a board connects any of those repos
   to it. Only admins: the App sees whatever its owner installed it on,
   private repos included, so a board owner who isn't an admin could
   otherwise attach someone else's repo to their board and read its PRs.

   The App's webhook (POST /api/github) is one of the `open` routes in
   index.ts: it has no viewer, and nothing it does happens until GitHub's
   signature over the body checks out against the App's webhook secret. A
   delivery lands on every board its repo is connected to, on the tasks of
   that board whose keys the code names (domain/github.ts):

     push          a branch named with a key, or whose new commits name keys
                   (a story's branch, COPL-271): on those tasks, open;
                   deleted, closed
     pull_request  a PR naming keys in its branch, title or closing keywords
     check_suite,  CI on a head commit, for whichever branch or PR has it
     status

   A PR merged into the repo's default branch that closes a task (by its
   branch or a closing keyword) moves it to the board's done stage, through patchTask as the person who
   connected the repo, so it is their role that is checked, the parents
   follow and claims end as for any move, and the history says "via GitHub".
   Everything else only annotates.
   ========================================================================== */

import { ciFrom, parseRemote, parseRepo, pullRefs, keysIn, verifySignature, type CodeRef, type PullState } from "@/domain/github";
import type { AppManifestForm, BoardRepo, RepoChoices, Viewer } from "@/domain/types";
import { requireAdmin, requireBoard } from "../access";
import { cookie, readCookie, redirect } from "../auth";
import type { Env } from "../env";
import { badRequest, conflict, HttpError, json, notFound, nowIso, randomToken, readJson } from "../http";
import type { Changes } from "../live";
import { finishManifest, githubApp, installedRepos, manifest, webhookSecret } from "../githubApp";
import { boardAudience, bumped, taskChange } from "../repo/boards";
import { findRepo, listRepos } from "../repo/github";
import { adminIds } from "./admin";
import { eventStatement, listStages } from "../repo/tasks";
import { findUserById, rowToUser } from "../repo/users";
import { asVia } from "../tokens";
import { browserUser } from "../viewer";
import { patchTask } from "./tasks";
import { DRIFT_CONTEXT, measureDrift, openPulls } from "../drift";

/** Most a delivery may weigh. GitHub caps payloads at 25 MB; ours never need that. */
const MAX_BODY = 5 * 1024 * 1024;

/* ---------------------------------------------------------- the App ---- */

const STATE_COOKIE = "copland_github";

/** GET /api/admin/github: the App, or null. */
export async function getAdminGithub(env: Env, viewer: Viewer): Promise<Response> {
  requireAdmin(viewer);
  return json({ app: await githubApp(env.DB) });
}

/**
 * POST /api/admin/github/manifest: what the browser posts to GitHub to make
 * the App, and a state cookie the callback checks, so a code only counts
 * when this browser asked for it.
 */
export async function postManifest(viewer: Viewer, url: URL): Promise<Response> {
  requireAdmin(viewer);
  const state = randomToken();
  const form: AppManifestForm = {
    action: `https://github.com/settings/apps/new?state=${state}`,
    manifest: JSON.stringify(manifest(url.origin)),
  };
  const response = json(form);
  response.headers.append("set-cookie", cookie(STATE_COOKIE, state, { path: "/auth/github", maxAge: 3600, secure: url.protocol === "https:" }));
  return response;
}

/**
 * GET /auth/github/callback?code&state: GitHub made the App. Trade the code
 * for it, keep it, and go install it. A person in a browser reads this, so
 * failures land on the app with a reason, not as JSON.
 */
export async function finishGithubApp(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const clear = cookie(STATE_COOKIE, "", { path: "/auth/github", maxAge: 0, secure: url.protocol === "https:" });
  const user = await browserUser(request, env);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!user?.is_admin) return redirect("/?github=admins-only", [clear]);
  if (!code || !state || state !== readCookie(request, STATE_COOKIE)) return redirect("/?github=failed", [clear]);
  const { installUrl } = await finishManifest(env, code, user.id);
  return redirect(installUrl, [clear]);
}

/** DELETE /api/admin/github: forget the App. Its repos stay on their boards and hear nothing until there is an App again. */
export async function deleteAdminGithub(env: Env, viewer: Viewer, changes: Changes): Promise<Response> {
  requireAdmin(viewer);
  await env.DB.prepare(`DELETE FROM github_app WHERE id = 1`).run();
  changes.notify(await adminIds(env), "admin");
  return json({ ok: true });
}

/* ------------------------------------------------------- connecting ---- */

/** GET /api/boards/:id/repos/available: the App's repos an admin owning this board can connect. */
export async function getAvailableRepos(env: Env, viewer: Viewer, boardId: string): Promise<Response> {
  requireAdmin(viewer);
  await requireBoard(env.DB, viewer, boardId, "owner");
  const app = await githubApp(env.DB);
  const connected = new Set((await listRepos(env.DB, boardId)).map((r) => r.repo));
  const repos = app ? (await installedRepos(env)).filter((r) => !connected.has(r)) : [];
  const out: RepoChoices = { app, repos };
  return json(out);
}

/**
 * POST /api/boards/:id/repos: { repo } connects a GitHub repo the App is
 * installed on, for an admin who owns the board; { remote } a plain git
 * remote (COPL-95), for the board's owner: Copland never touches it, only
 * daemons clone it, with their owners' credentials.
 */
export async function postRepo(request: Request, env: Env, viewer: Viewer, boardId: string, changes: Changes): Promise<Response> {
  const body = await readJson(request);
  if (body.remote !== undefined) return postRemote(env, viewer, boardId, body.remote, changes);
  requireAdmin(viewer);
  await requireBoard(env.DB, viewer, boardId, "owner");
  const repo = parseRepo(body.repo);
  if (!repo) throw badRequest("`repo` must be a GitHub repo as owner/name");
  if (!(await githubApp(env.DB))) throw conflict("This instance has no GitHub App yet: an admin makes one in settings › instance › github");
  if (!(await installedRepos(env)).includes(repo)) throw badRequest(`The GitHub App isn't installed on ${repo}`);
  const taken = await env.DB.prepare(`SELECT 1 FROM board_repos WHERE board_id = ?1 AND repo = ?2`).bind(boardId, repo).first();
  if (taken) throw conflict(`${repo} is already connected to this board`);

  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(
      id,
      boardId,
      repo,
      viewer.user.id,
      nowIso(),
    ),
    eventStatement(env.DB, { boardId, taskId: null, actorId: viewer.user.id, kind: "board.repo", after: { repo } }),
  ]);
  changes.board(await boardAudience(env.DB, boardId), { board: boardId });
  const out: BoardRepo = (await findRepo(env.DB, id))!;
  return json(out, { status: 201 });
}

async function postRemote(env: Env, viewer: Viewer, boardId: string, raw: unknown, changes: Changes): Promise<Response> {
  await requireBoard(env.DB, viewer, boardId, "owner");
  const parsed = parseRemote(raw);
  if (!parsed) throw badRequest("`remote` must be a git remote: an https or ssh URL, user@host:path, or an absolute path");
  const taken = await env.DB.prepare(`SELECT 1 FROM board_repos WHERE board_id = ?1 AND repo = ?2`).bind(boardId, parsed.name).first();
  if (taken) throw conflict(`${parsed.name} is already this board's code`);
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO board_repos (id, board_id, repo, kind, remote, connected_by, created_at) VALUES (?1, ?2, ?3, 'git', ?4, ?5, ?6)`,
    ).bind(id, boardId, parsed.name, parsed.remote, viewer.user.id, nowIso()),
    eventStatement(env.DB, { boardId, taskId: null, actorId: viewer.user.id, kind: "board.repo", after: { repo: parsed.name } }),
  ]);
  changes.board(await boardAudience(env.DB, boardId), { board: boardId });
  const out: BoardRepo = (await findRepo(env.DB, id))!;
  return json(out, { status: 201 });
}

/** DELETE /api/boards/:id/repos/:repoId: owners, admin or not; taking access away needs no more. The tasks' code from it goes with it. */
export async function deleteRepo(env: Env, viewer: Viewer, boardId: string, repoId: string, changes: Changes): Promise<Response> {
  await requireBoard(env.DB, viewer, boardId, "owner");
  const row = await env.DB.prepare(`SELECT repo FROM board_repos WHERE id = ?1 AND board_id = ?2`)
    .bind(repoId, boardId)
    .first<{ repo: string }>();
  if (!row) throw notFound("No such repo on this board");
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM task_code WHERE repo_id = ?1`).bind(repoId),
    env.DB.prepare(`DELETE FROM board_repos WHERE id = ?1`).bind(repoId),
    eventStatement(env.DB, { boardId, taskId: null, actorId: viewer.user.id, kind: "board.repo", before: { repo: row.repo } }),
  ]);
  changes.board(await boardAudience(env.DB, boardId), { board: boardId });
  return json({ ok: true });
}

/* ---------------------------------------------------------- webhook ---- */

/** A board the delivery's repo is connected to. */
interface HookRow {
  id: string;
  board_id: string;
  board_key: string;
  repo: string;
  connected_by: string;
}

/* Only what we read of GitHub's payloads. */
interface Payload {
  repository?: { full_name?: string; default_branch?: string };
  /** A commit status's name; Copland's own copland/drift comes back as one too. */
  context?: string;
  ref?: string;
  after?: string;
  deleted?: boolean;
  /** A push's commits; distinct is false for one already pushed elsewhere (main merged in). */
  commits?: { message?: string; distinct?: boolean }[];
  action?: string;
  pull_request?: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    state: "open" | "closed";
    draft?: boolean;
    merged?: boolean;
    head: { ref: string; sha: string };
    base?: { ref: string };
  };
  check_suite?: { head_sha: string; conclusion: string | null; created_at?: string };
  sha?: string;
  state?: string;
  /** A commit status's time. */
  created_at?: string;
}

/** POST /api/github: a delivery from the App's webhook. No viewer; the signature is the only way in. */
export async function postWebhook(request: Request, env: Env, ctx: ExecutionContext, changes: Changes): Promise<Response> {
  const secret = await webhookSecret(env);
  if (!secret) throw notFound("This instance has no GitHub App");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) throw new HttpError(413, "Delivery too large");
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, "Delivery too large");
  if (!(await verifySignature(secret, raw, request.headers.get("x-hub-signature-256")))) {
    throw new HttpError(401, "Bad or missing X-Hub-Signature-256");
  }
  let payload: Payload;
  try {
    payload = JSON.parse(raw) as Payload;
  } catch {
    throw badRequest("The delivery is not JSON");
  }

  const event = request.headers.get("x-github-event") ?? "unknown";
  const repo = payload.repository?.full_name?.toLowerCase();
  /* ping, installation and the like name no repo, or one no board has: nothing to do. */
  if (!repo) return json({ ok: true, event, touched: false });
  const { results: hooks } = await env.DB.prepare(
    `SELECT r.id, r.board_id, b.key AS board_key, r.repo, r.connected_by
       FROM board_repos r JOIN boards b ON b.id = r.board_id WHERE r.repo = ?1 AND r.kind = 'github' AND b.archived_at IS NULL`,
  )
    .bind(repo)
    .all<HookRow>();
  if (!hooks.length) return json({ ok: true, event, touched: false });

  const now = nowIso();
  await env.DB.prepare(`UPDATE board_repos SET last_delivery_at = ?2, last_event = ?3 WHERE repo = ?1 AND kind = 'github'`).bind(repo, now, event).run();

  let touched = false;
  for (const hook of hooks) {
    let tasks: string[] = [];
    if (event === "push") tasks = await onPush(env, hook, payload, now);
    else if (event === "pull_request") tasks = await onPull(env, hook, payload, now, changes);
    else if (event === "check_suite" && payload.action === "completed" && payload.check_suite) {
      const suite = payload.check_suite;
      tasks = await onCi(env, hook.id, suite.head_sha, suite.conclusion, suite.created_at ?? null, now);
    } else if (event === "status" && payload.sha && payload.context !== DRIFT_CONTEXT) {
      tasks = await onCi(env, hook.id, payload.sha, payload.state ?? null, payload.created_at ?? null, now);
    }
    touched ||= tasks.length > 0;
    /* The tasks whose code changed, bumped after their write: a board read
       between the two has the write already and reads it again, never misses
       it. A delivery that touched no task sends nothing (most of them: CI
       on main); the repo's last delivery in board settings shows at the
       board's next whole read. */
    if (!tasks.length) continue;
    const version = await bumped(env.DB, hook.board_id, []);
    changes.board(await boardAudience(env.DB, hook.board_id), await taskChange(env.DB, hook.board_id, version, tasks));
  }
  measureLater(env, ctx, event, payload, repo, new URL(request.url).origin);
  return json({ ok: true, event, touched });
}

/**
 * Drift (COPL-93), measured after the webhook has answered, on PRs into the
 * default branch: one that opened or moved (retargeted onto it included), or
 * every open one when the default branch moved.
 */
function measureLater(env: Env, ctx: ExecutionContext, event: string, payload: Payload, repo: string, origin: string): void {
  const say = (what: string) => (error: unknown) =>
    console.warn(`measuring drift for ${what}: ${error instanceof Error ? error.message : error}`);
  const pr = payload.pull_request;
  const main = payload.repository?.default_branch;
  if (event === "pull_request" && pr?.state === "open" && main && pr.base?.ref === main && MOVES.includes(payload.action ?? "")) {
    const ref = { repo, number: pr.number, head: pr.head.sha, into: pr.base.ref };
    ctx.waitUntil(measureDrift(env, ctx, ref, origin).then(() => undefined, say(`${repo}#${pr.number}`)));
  }
  if (event === "push" && main && payload.ref === `refs/heads/${main}` && !payload.deleted) {
    ctx.waitUntil(
      (async () => {
        for (const ref of await openPulls(env.DB, repo, main)) {
          await measureDrift(env, ctx, ref, origin).catch(say(`${repo}#${ref.number}`));
        }
      })(),
    );
  }
}

/** What a PR does that can change its drift. */
const MOVES = ["opened", "reopened", "synchronize", "ready_for_review", "edited"];

/** The live tasks on the hook's board with these numbers, as number → id. */
async function tasksNumbered(env: Env, hook: HookRow, numbers: number[]): Promise<Map<number, string>> {
  if (!numbers.length) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT id, number FROM tasks WHERE board_id = ?1 AND deleted_at IS NULL AND number IN (${numbers.map((_, i) => `?${i + 2}`).join(", ")})`,
  )
    .bind(hook.board_id, ...numbers)
    .all<{ id: string; number: number }>();
  return new Map(results.map((r) => [r.number, r.id]));
}

/**
 * One task's branch or PR, inserted or brought up to date. CI belongs to a
 * commit, so a new head forgets it until the new commit's checks report.
 */
export function upsertCode(
  env: Env,
  link: {
    taskId: string;
    repoId: string;
    kind: "branch" | "pull";
    name: string;
    title: string | null;
    url: string;
    state: PullState;
    ref: CodeRef;
    headSha: string | null;
    /** A PR's target branch: drift measures only PRs into the default branch. */
    baseRef?: string | null;
  },
  now: string,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO task_code (id, task_id, repo_id, kind, name, title, url, state, ref, head_sha, ci, updated_at, base_ref)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, ?11, ?12)
     ON CONFLICT (task_id, repo_id, kind, name) DO UPDATE SET
       title = excluded.title, url = excluded.url, state = excluded.state, ref = excluded.ref,
       ci = CASE WHEN excluded.head_sha IS NULL OR task_code.head_sha IS excluded.head_sha THEN task_code.ci ELSE NULL END,
       ci_at = CASE WHEN excluded.head_sha IS NULL OR task_code.head_sha IS excluded.head_sha THEN task_code.ci_at ELSE NULL END,
       head_sha = coalesce(excluded.head_sha, task_code.head_sha),
       base_ref = coalesce(excluded.base_ref, task_code.base_ref),
       updated_at = excluded.updated_at`,
  ).bind(
    crypto.randomUUID(),
    link.taskId,
    link.repoId,
    link.kind,
    link.name,
    link.title,
    link.url,
    link.state,
    link.ref,
    link.headSha,
    now,
    link.baseRef ?? null,
  );
}

/* Each of these answers the tasks whose code it changed. */

/**
 * A push links the branch to the tasks it names: by its name, and (COPL-271)
 * by the messages of the commits new in this push, which is how a lane's
 * cards, committed one after another on their story's one branch, get that
 * branch as their code. Commits a push only brings over from elsewhere (main
 * merged in) aren't distinct, so they name nothing, and neither does any
 * commit pushed to the default branch, where merges land. Every task already on
 * the branch moves with it: its head, and closed once it is deleted.
 */
export async function onPush(env: Env, hook: HookRow, payload: Payload, now: string): Promise<string[]> {
  const branch = payload.ref?.startsWith("refs/heads/") ? payload.ref.slice("refs/heads/".length) : null;
  if (!branch) return [];
  const named = new Set(keysIn(hook.board_key, branch));
  /* The default branch is where work lands, not where it is done: a merge's commits name tasks there too. */
  const mentioned =
    payload.deleted || branch === payload.repository?.default_branch
      ? []
      : (payload.commits ?? []).filter((c) => c.distinct !== false).flatMap((c) => keysIn(hook.board_key, c.message ?? ""));
  const tasks = await tasksNumbered(env, hook, [...new Set([...named, ...mentioned])]);
  const url = `https://github.com/${hook.repo}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;
  const sha = payload.deleted ? null : (payload.after ?? null);
  const state: PullState = payload.deleted ? "closed" : "open";
  const [moved] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE task_code SET state = ?3,
         ci = CASE WHEN ?4 IS NULL OR head_sha IS ?4 THEN ci ELSE NULL END,
         ci_at = CASE WHEN ?4 IS NULL OR head_sha IS ?4 THEN ci_at ELSE NULL END,
         head_sha = coalesce(?4, head_sha), updated_at = ?5
        WHERE repo_id = ?1 AND kind = 'branch' AND name = ?2 RETURNING task_id`,
    ).bind(hook.id, branch, state, sha, now),
    ...[...tasks].map(([number, taskId]) =>
      upsertCode(
        env,
        { taskId, repoId: hook.id, kind: "branch", name: branch, title: null, url, state, ref: named.has(number) ? "closes" : "mentions", headSha: sha },
        now,
      ),
    ),
  ]);
  return [...new Set([...tasks.values(), ...(moved.results as { task_id: string }[]).map((r) => r.task_id)])];
}

export async function onPull(env: Env, hook: HookRow, payload: Payload, now: string, changes: Changes): Promise<string[]> {
  const pr = payload.pull_request;
  if (!pr) return [];
  const refs = pullRefs(hook.board_key, { branch: pr.head.ref, title: pr.title, body: pr.body ?? "" });
  const tasks = await tasksNumbered(env, hook, [...refs.keys()]);
  const state: PullState = pr.merged ? "merged" : pr.state === "closed" ? "closed" : pr.draft ? "draft" : "open";
  const name = String(pr.number);
  const linked = [...tasks].map(([number, taskId]) => ({ taskId, ref: refs.get(number)! }));

  /* A PR edited to stop naming a task comes off it. */
  const keep = linked.map((l) => l.taskId);
  const [dropped] = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM task_code WHERE repo_id = ?1 AND kind = 'pull' AND name = ?2${keep.length ? ` AND task_id NOT IN (${keep.map((_, i) => `?${i + 3}`).join(", ")})` : ""} RETURNING task_id`,
    ).bind(hook.id, name, ...keep),
    ...linked.map((l) =>
      upsertCode(
        env,
        {
          taskId: l.taskId,
          repoId: hook.id,
          kind: "pull",
          name,
          title: pr.title.slice(0, 300),
          url: pr.html_url,
          state,
          ref: l.ref,
          headSha: pr.head.sha,
          baseRef: pr.base?.ref ?? null,
        },
        now,
      ),
    ),
  ]);

  /* Only work that reached the repo's default branch is done: a merge into another branch links, and closes nothing. */
  if (payload.action === "closed" && pr.merged && pr.base?.ref === payload.repository?.default_branch) {
    await closeMerged(env, hook, linked.filter((l) => l.ref === "closes").map((l) => l.taskId), changes);
  }
  return [...new Set([...keep, ...(dropped.results as { task_id: string }[]).map((r) => r.task_id)])];
}

/**
 * Move the tasks a merged PR closes to the board's first done stage, as the
 * person who connected the repo. A task already closed stays where it is; one
 * they can no longer edit (they left the board, or became a viewer) is only
 * annotated.
 */
async function closeMerged(env: Env, hook: HookRow, taskIds: string[], changes: Changes): Promise<void> {
  if (!taskIds.length) return;
  const done = (await listStages(env.DB, hook.board_id)).find((s) => s.category === "done");
  const person = await findUserById(env.DB, hook.connected_by);
  if (!done || !person || person.disabled_at) return;
  const viewer: Viewer = { user: rowToUser(person) };
  for (const taskId of taskIds) {
    const closed = await env.DB.prepare(`SELECT completed_at FROM tasks WHERE id = ?1`).bind(taskId).first<{ completed_at: string | null }>();
    if (!closed || closed.completed_at) continue;
    const move = new Request("https://copland.invalid/", { method: "PATCH", body: JSON.stringify({ stageId: done.id }) });
    try {
      await asVia("GitHub", () => patchTask(move, env, viewer, taskId, changes));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
    }
  }
}

/**
 * A check suite or commit status on commit sha, started at `at` (null when
 * GitHub didn't say). It lands only on the code whose head is that commit, so
 * a report on an old head touches nothing. One state per commit, not per
 * check: the latest report wins, except that a failure stays until a new
 * commit, so one green check can't hide another's red. A report that started
 * before the one recorded arrives late and changes nothing: a run superseded
 * by a newer one doesn't turn a green commit red (COPL-269).
 */
export async function onCi(env: Env, repoId: string, sha: string, raw: string | null, at: string | null, now: string): Promise<string[]> {
  const ci = ciFrom(raw);
  if (!ci) return [];
  const { results } = await env.DB.prepare(
    `UPDATE task_code SET
       ci = CASE WHEN ci = 'failure' THEN ci ELSE ?3 END,
       ci_at = CASE WHEN ci = 'failure' THEN ci_at ELSE ?5 END,
       updated_at = ?4
     WHERE repo_id = ?1 AND head_sha = ?2 AND (?5 IS NULL OR ci_at IS NULL OR ci_at <= ?5)
     RETURNING task_id`,
  )
    .bind(repoId, sha, ci, now, at)
    .all<{ task_id: string }>();
  return [...new Set(results.map((r) => r.task_id))];
}
