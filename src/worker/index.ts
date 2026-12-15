/* ============================================================================
   Worker entry. Routing only; no business logic lives here.
   ----------------------------------------------------------------------------
     /auth/*    sign-in: Google redirect, invite links, callback, logout; the
                GitHub App's creation callback (routes/github.ts)
     /api/*     resolve the viewer (API token, session cookie, or
                DEV_USER_EMAIL on localhost) → route → JSON. A successful write then tells the
                affected users' open tabs what changed (live.ts). Two
                routes come before any of that and have no viewer at all:
                a box's device login, start and poll (routes/device.ts),
                and GitHub App's webhook deliveries (routes/github.ts).
     /api/live  a tab's WebSocket for those messages, or a daemon's (Bearer token)
     /mcp, /oauth/*, /.well-known/oauth-*
                AI assistants: the MCP server and its OAuth (integrations.ts).
                /api also takes the same tokens as a Bearer header.
     anything   the built SPA from the ASSETS binding

   Identity is resolved once, before any route runs, so no route can forget
   to authenticate. Authorization is the route's job: requireBoard and
   requireAdmin in access.ts. The route table is the whole API.

   The viewer may be an agent (docs/AGENT-IDENTITIES.md). Board routes need
   nothing extra, requireBoard caps it. Personal routes are wrapped in
   mine(grant) below, which decides whether an agent gets its owner's data;
   a new personal route gets that wrapper too.
   ========================================================================== */

import { TAB_HEADER } from "@/domain/live";
import type { AgentGrant, Viewer } from "@/domain/types";
import { VERSION, VERSION_HEADER } from "@/domain/version";
import { personalViewer } from "./access";
import { finishLogin, logout, startCalendarConnect, startLogin } from "./auth";
import { sweepStaleRuns, sweepStranded } from "./deadRuns";
import type { Env } from "./env";
import { housekeep, hourlyTick } from "./housekeeping";
import { purge } from "./purge";
import { errorResponse, HttpError, notFound } from "./http";
import { connectDesk, deskOn } from "./desk";
import { Changes, connectLive } from "./live";
import { Router, type Params } from "./router";
import { deleteInvite, getInvites, getUsers, patchUser, postInvite } from "./routes/admin";
import { deleteOrphans, getOrphans } from "./routes/orphans";
import {
  deleteBoard,
  deleteMember,
  getBoard,
  getBoardChanges,
  getBoardShell,
  getClosed,
  getBoards,
  getPeople,
  patchBoard,
  patchMember,
  postBoard,
  postMember,
} from "./routes/boards";
import {
  deleteAccount,
  deleteCalendar,
  getCalendarSetup,
  getEvents,
  patchCalendar,
  postAccountSync,
  postEvent,
  postIcsFeed,
  putEvent,
  removeEvent,
} from "./routes/calendar";
import { deleteTaskAttachment, getAttachment, postTaskAttachment, postUpload } from "./routes/attachments";
import {
  deleteAdminGithub,
  deleteRepo,
  finishGithubApp,
  getAdminGithub,
  getAvailableRepos,
  postManifest,
  postRepo,
  postWebhook,
} from "./routes/github";
import { deleteBoardDoc, getBoardDoc, patchBoardDoc, postBoardDoc, putBoardNotes } from "./routes/docs";
import { deleteComment, getComments, getTaskEvents, patchComment, postComment } from "./routes/comments";
import { deleteLabel, deleteStage, patchLabel, patchStage, postLabel, postStage, putStageOrder } from "./routes/stages";
import { postPlan } from "./routes/plans";
import { deleteTask, getDependents, getTask, patchTask, postTask } from "./routes/tasks";
import { getMyWork, getReady } from "./routes/work";
import { getWired } from "./routes/wired";
import {
  deleteClaim,
  deleteMessageClaim,
  getCurrentRun,
  getRun,
  getTaskRun,
  postClaim,
  postMessageClaim,
  postRun,
  postRunFinish,
  postRunNews,
  postRunSteps,
} from "./routes/runs";
import { getInbox, postInboxDismiss, postInboxRead } from "./routes/inbox";
import { getRecipients, postMessage } from "./routes/messages";
import { putAgentHost, putOwnHost } from "./routes/hosts";
import { getDevice, postDeviceApprove, postDeviceDeny, postDevicePoll, postDeviceStart, sweepDeviceRequests } from "./routes/device";
import { deleteOwnToken, deleteToken, getTokens, postToken, SELF_REVOKE_PATH } from "./routes/tokens";
import { handleIntegration, isIntegrationPath } from "./integrations";
import { getTaskDrift, postRevalidate } from "./drift";
import { getBoardOverlap, getTaskOverlap, putTaskFiles } from "./routes/files";
import { deleteMergeLock, getMergeCheck, getMergeLock, postMergeLock, tidyMergeLocks } from "./routes/mergeLock";
import { asAccess, bearerFrom, requireWriteScope, touchStatements } from "./tokens";
import { getMarketExtras } from "./routes/markets";
import { deleteNote, getNotes, patchNote, postNote } from "./routes/notes";
import { deleteAvatar, getAvatar, patchMe, putAvatar } from "./routes/profile";
import {
  deleteAgent,
  deleteAgentAvatar,
  deleteAgentBoard,
  getAgents,
  patchAgent,
  postAgent,
  putAgentAvatar,
  putAgentBoard,
} from "./routes/agents";
import { deleteVault, getMe, getSettings, getVault, patchSettings, putVault } from "./routes/personal";
import { resolveViewer } from "./viewer";

/* The Durable Object classes must be exported from the entry module. */
export { LiveHub } from "./live";
export { Desk } from "./desk";

interface Ctx {
  request: Request;
  env: Env;
  viewer: Viewer;
  url: URL;
  changes: Changes;
  /** For a route that calls out and finishes after it answers (drift.ts). */
  ctx: ExecutionContext;
}

/**
 * A personal route: a person reaches their own data, an agent its owner's
 * and only with `grant` (null: never). The handler runs as the owner, so it
 * needs no idea agents exist. See personalViewer in access.ts.
 */
function mine(grant: AgentGrant | null, handler: (ctx: Ctx, params: Params) => Promise<Response>) {
  return (ctx: Ctx, params: Params) => handler({ ...ctx, viewer: personalViewer(ctx.viewer, grant) }, params);
}

const api = new Router<Ctx>()
  /* An agent's own: who it is and whom it acts for. */
  .on("GET", "/api/me", ({ request, env, viewer }) => getMe(env, viewer, request))
  .on("PATCH", "/api/me", mine(null, ({ request, env, viewer, changes }) => patchMe(request, env, viewer, changes)))
  .on("PUT", "/api/me/avatar", mine(null, ({ request, env, viewer, changes }) => putAvatar(request, env, viewer, changes)))
  .on("DELETE", "/api/me/avatar", mine(null, ({ env, viewer, changes }) => deleteAvatar(env, viewer, changes)))
  /* Keys are "avatars/<uuid>", pinned here like attachments below. */
  .on("GET", "/api/avatars/:id", ({ env, viewer }, { id }) => getAvatar(env, viewer, `avatars/${id}`))
  /* Not mine(grant): an agent's token lands in the agent's own hub and
     hears only what is sent to the agent (live.ts). */
  .on("GET", "/api/live", ({ request, env, ctx, url, viewer }) => {
    /* A person's tab: Desk is on for them, on every board they are on (COPL-256). */
    if (!viewer.access && viewer.user.kind === "person") {
      ctx.waitUntil(deskOn(env, ctx, viewer.user.id, url.origin).catch((error: unknown) => console.warn("turning Desk on", error)));
    }
    return connectLive(request, env, url, viewer);
  })
  /* Desk's chat (desk.ts, COPL-253): a person's own, in the app only, never a token. */
  .on("GET", "/api/desk/live", mine(null, ({ request, env, url, viewer, ctx }) => connectDesk(request, env, ctx, url, viewer)))
  /* Not mine(grant): an agent's inbox is its own, not its owner's. */
  .on("GET", "/api/inbox", ({ env, viewer, url }) => getInbox(env, viewer, url))
  .on("POST", "/api/inbox/read", ({ request, env, viewer, changes }) => postInboxRead(request, env, viewer, changes))
  .on("POST", "/api/inbox/dismiss", ({ request, env, viewer, changes }) => postInboxDismiss(request, env, viewer, changes))
  /* Not mine(grant) either: a message is from whoever sends it, to someone's own inbox. */
  .on("POST", "/api/messages", ({ request, env, viewer, changes }) => postMessage(request, env, viewer, changes))
  .on("GET", "/api/messages/recipients", ({ env, viewer }) => getRecipients(env, viewer))
  /* Not mine(grant): an agent's daemon reporting the machine it runs on, with
     the agent's own token; its owner reads it on GET /api/agents (routes/hosts.ts). */
  .on("PUT", "/api/hosts/self", ({ request, env, viewer, changes }) => putOwnHost(request, env, viewer, changes))

  .on("GET", "/api/settings", mine(null, ({ env, viewer }) => getSettings(env, viewer)))
  .on("PATCH", "/api/settings", mine(null, ({ request, env, viewer, changes }) => patchSettings(request, env, viewer, changes)))
  .on("GET", "/api/vault", mine(null, ({ env, viewer }) => getVault(env, viewer)))
  .on(
    "PUT",
    "/api/vault/:name",
    mine(null, ({ request, env, viewer, changes }, { name }) => putVault(request, env, viewer, name, changes)),
  )
  .on("DELETE", "/api/vault/:name", mine(null, ({ env, viewer, changes }, { name }) => deleteVault(env, viewer, name, changes)))
  .on("GET", "/api/tokens", mine(null, ({ env, viewer }) => getTokens(env, viewer)))
  .on("POST", "/api/tokens", mine(null, ({ request, env, viewer, changes }) => postToken(request, env, viewer, changes)))
  /* Not mine(grant): a token, a person's or an agent's, revoking itself and
     nothing else (routes/tokens.ts). Before /:id, which would take "self". */
  .on("DELETE", "/api/tokens/self", ({ env, viewer, changes }) => deleteOwnToken(env, viewer, changes))
  .on("DELETE", "/api/tokens/:id", mine(null, ({ env, viewer, changes }, { id }) => deleteToken(env, viewer, id, changes)))
  /* Device login (routes/device.ts): a person approves a box in the app, never
     with a token. The box's own two routes are in `open`, below. */
  .on("GET", "/api/device/:userCode", mine(null, ({ env, viewer }, { userCode }) => getDevice(env, viewer, userCode)))
  .on("POST", "/api/device/approve", mine(null, ({ request, env, viewer, changes }) => postDeviceApprove(request, env, viewer, changes)))
  .on("POST", "/api/device/deny", mine(null, ({ request, env, viewer }) => postDeviceDeny(request, env, viewer)))
  .on("GET", "/api/agents", mine(null, ({ env, viewer }) => getAgents(env, viewer)))
  .on("POST", "/api/agents", mine(null, ({ request, env, viewer, changes }) => postAgent(request, env, viewer, changes)))
  .on("PATCH", "/api/agents/:id", mine(null, ({ request, env, viewer, changes }, { id }) => patchAgent(request, env, viewer, id, changes)))
  /* Which box runs it (COPL-263): the owner's, from the app or their own token; never the agent. */
  .on("PUT", "/api/agents/:id/hosts/:hostname", mine(null, ({ request, env, viewer, changes }, { id, hostname }) =>
    putAgentHost(request, env, viewer, id, hostname, changes),
  ))
  .on("DELETE", "/api/agents/:id", mine(null, ({ env, viewer, changes }, { id }) => deleteAgent(env, viewer, id, changes)))
  .on(
    "PUT",
    "/api/agents/:id/avatar",
    mine(null, ({ request, env, viewer, changes }, { id }) => putAgentAvatar(request, env, viewer, id, changes)),
  )
  .on("DELETE", "/api/agents/:id/avatar", mine(null, ({ env, viewer, changes }, { id }) => deleteAgentAvatar(env, viewer, id, changes)))
  .on(
    "PUT",
    "/api/agents/:id/boards/:boardId",
    mine(null, ({ request, env, viewer, changes }, p) => putAgentBoard(request, env, viewer, p.id, p.boardId, changes)),
  )
  .on(
    "DELETE",
    "/api/agents/:id/boards/:boardId",
    mine(null, ({ env, viewer, changes }, p) => deleteAgentBoard(env, viewer, p.id, p.boardId, changes)),
  )

  .on("GET", "/api/notes", mine("notes:read", ({ env, viewer }) => getNotes(env, viewer)))
  .on("POST", "/api/notes", mine("notes:write", ({ request, env, viewer, changes }) => postNote(request, env, viewer, changes)))
  .on(
    "PATCH",
    "/api/notes/:id",
    mine("notes:write", ({ request, env, viewer, changes }, { id }) => patchNote(request, env, viewer, id, changes)),
  )
  .on("DELETE", "/api/notes/:id", mine("notes:write", ({ env, viewer, changes }, { id }) => deleteNote(env, viewer, id, changes)))
  .on("GET", "/api/markets/coingecko", mine(null, ({ env, viewer }) => getMarketExtras(env, viewer)))
  /* The /wired pane: what your agents have on. Yours alone; an agent reads its own work through my_work. */
  .on("GET", "/api/wired", mine(null, ({ env, viewer, url }) => getWired(env, viewer, url)))

  .on("GET", "/api/calendar", mine("calendar:read", ({ env, viewer }) => getCalendarSetup(env, viewer)))
  .on(
    "POST",
    "/api/calendar/accounts/:id/sync",
    mine(null, ({ env, viewer, changes }, { id }) => postAccountSync(env, viewer, id, changes)),
  )
  .on(
    "DELETE",
    "/api/calendar/accounts/:id",
    mine(null, ({ env, viewer, changes }, { id }) => deleteAccount(env, viewer, id, changes)),
  )
  .on("POST", "/api/calendar/ics", mine(null, ({ request, env, viewer, changes }) => postIcsFeed(request, env, viewer, changes)))
  .on(
    "PATCH",
    "/api/calendar/calendars/:id",
    mine(null, ({ request, env, viewer, changes }, { id }) => patchCalendar(request, env, viewer, id, changes)),
  )
  .on(
    "DELETE",
    "/api/calendar/calendars/:id",
    mine(null, ({ env, viewer, changes }, { id }) => deleteCalendar(env, viewer, id, changes)),
  )
  .on("GET", "/api/calendar/events", mine("calendar:read", ({ env, viewer, url }) => getEvents(env, viewer, url)))
  .on("POST", "/api/calendar/events", mine(null, ({ request, env, viewer, changes }) => postEvent(request, env, viewer, changes)))
  .on(
    "PUT",
    "/api/calendar/events/:calendarId/:eventId",
    mine(null, ({ request, env, viewer, changes }, p) => putEvent(request, env, viewer, p.calendarId, p.eventId, changes)),
  )
  .on(
    "DELETE",
    "/api/calendar/events/:calendarId/:eventId",
    mine(null, ({ env, viewer, changes }, p) => removeEvent(env, viewer, p.calendarId, p.eventId, changes)),
  )

  .on("GET", "/api/boards", ({ env, viewer }) => getBoards(env, viewer))
  .on("POST", "/api/boards", ({ request, env, viewer, changes }) => postBoard(request, env, viewer, changes))
  .on("GET", "/api/boards/:id", ({ env, viewer }, { id }) => getBoard(env, viewer, id))
  .on("GET", "/api/boards/:id/shell", ({ env, viewer }, { id }) => getBoardShell(env, viewer, id))
  .on("GET", "/api/boards/:id/changes", ({ env, viewer, url }, { id }) => getBoardChanges(env, viewer, id, url))
  .on("GET", "/api/boards/:id/closed", ({ env, viewer, url }, { id }) => getClosed(env, viewer, id, url))
  .on("GET", "/api/boards/:id/overlap", ({ env, viewer }, { id }) => getBoardOverlap(env, viewer, id))
  .on("PATCH", "/api/boards/:id", ({ request, env, viewer, changes }, { id }) =>
    patchBoard(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/boards/:id", ({ env, viewer, changes }, { id }) => deleteBoard(env, viewer, id, changes))
  .on("POST", "/api/boards/:id/members", ({ request, env, viewer, url, changes }, { id }) =>
    postMember(request, env, viewer, id, url, changes),
  )
  .on("PATCH", "/api/boards/:id/members/:userId", ({ request, env, viewer, changes }, p) =>
    patchMember(request, env, viewer, p.id, p.userId, changes),
  )
  .on("DELETE", "/api/boards/:id/members/:userId", ({ env, viewer, changes }, p) =>
    deleteMember(env, viewer, p.id, p.userId, changes),
  )
  /* A board's rules and reference docs: editors write, anyone on it reads (routes/docs.ts). */
  .on("PUT", "/api/boards/:id/notes", ({ request, env, viewer, changes }, { id }) =>
    putBoardNotes(request, env, viewer, id, changes),
  )
  .on("POST", "/api/boards/:id/docs", ({ request, env, viewer, changes }, { id }) =>
    postBoardDoc(request, env, viewer, id, changes),
  )
  .on("GET", "/api/boards/:id/docs/:docId", ({ env, viewer }, p) => getBoardDoc(env, viewer, p.id, p.docId))
  .on("PATCH", "/api/boards/:id/docs/:docId", ({ request, env, viewer, changes }, p) =>
    patchBoardDoc(request, env, viewer, p.id, p.docId, changes),
  )
  .on("DELETE", "/api/boards/:id/docs/:docId", ({ env, viewer, changes }, p) =>
    deleteBoardDoc(env, viewer, p.id, p.docId, changes),
  )
  /* GitHub repos on a board: an admin who owns it connects one of the App's repos; any owner disconnects (routes/github.ts). */
  .on("GET", "/api/boards/:id/repos/available", ({ env, viewer }, { id }) => getAvailableRepos(env, viewer, id))
  .on("POST", "/api/boards/:id/repos", ({ request, env, viewer, changes }, { id }) =>
    postRepo(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/boards/:id/repos/:repoId", ({ env, viewer, changes }, p) =>
    deleteRepo(env, viewer, p.id, p.repoId, changes),
  )
  /* The share picker's search: handles and pictures, never emails; people only (requirePerson). */
  .on("GET", "/api/people", ({ env, viewer, url }) => getPeople(env, viewer, url))

  .on("POST", "/api/boards/:id/tasks", ({ request, env, viewer, changes }, { id }) =>
    postTask(request, env, viewer, id, changes),
  )
  /* A whole plan in one write, ready only once all of it exists (COPL-303). */
  .on("POST", "/api/boards/:id/plans", ({ request, env, viewer, changes }, { id }) =>
    postPlan(request, env, viewer, id, changes),
  )
  /* Before /api/tasks/:id, which would otherwise take "mine" for a task. */
  .on("GET", "/api/tasks/mine", ({ env, viewer }) => getMyWork(env, viewer))
  /* Also before /:id: what the caller can start now; the daemon pulls it (COPL-86). */
  .on("GET", "/api/tasks/ready", ({ env, viewer, url }) => getReady(env, viewer, url))
  .on("GET", "/api/tasks/:id", ({ env, viewer }, { id }) => getTask(env, viewer, id))
  /* The open tasks waiting on it: the daemon's chains (COPL-212). */
  .on("GET", "/api/tasks/:id/dependents", ({ env, viewer }, { id }) => getDependents(env, viewer, id))
  .on("PATCH", "/api/tasks/:id", ({ request, env, viewer, changes }, { id }) =>
    patchTask(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/tasks/:id", ({ env, viewer, changes }, { id }) => deleteTask(env, viewer, id, changes))
  .on("POST", "/api/uploads", ({ request, env, viewer }) => postUpload(request, env, viewer))
  /* Keys are "attachments/<uuid>": the prefix is part of the key and the route
     pins it, so only that R2 namespace is reachable here. */
  .on("GET", "/api/attachments/attachments/:id", ({ env, viewer, url }, { id }) =>
    getAttachment(env, viewer, `attachments/${id}`, url.searchParams.get("download") === "1"),
  )
  .on("POST", "/api/tasks/:id/attachments", ({ request, env, viewer, changes }, { id }) =>
    postTaskAttachment(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/tasks/:id/attachments/:attachmentId", ({ env, viewer, changes }, p) =>
    deleteTaskAttachment(env, viewer, p.id, p.attachmentId, changes),
  )
  .on("GET", "/api/tasks/:id/comments", ({ env, viewer }, { id }) => getComments(env, viewer, id))
  .on("POST", "/api/tasks/:id/comments", ({ request, env, viewer, changes }, { id }) =>
    postComment(request, env, viewer, id, changes),
  )
  .on("PATCH", "/api/comments/:id", ({ request, env, viewer, changes }, { id }) =>
    patchComment(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/comments/:id", ({ env, viewer, changes }, { id }) => deleteComment(env, viewer, id, changes))
  .on("GET", "/api/tasks/:id/events", ({ env, viewer }, { id }) => getTaskEvents(env, viewer, id))
  /* Drift (drift.ts, COPL-75): what main changed under the task's open PRs, and re-checking it. */
  .on("GET", "/api/tasks/:id/drift", ({ env, ctx, viewer, url }, { id }) => getTaskDrift(env, ctx, viewer, id, url.origin))
  .on("POST", "/api/tasks/:id/revalidate", ({ request, env, ctx, viewer, url, changes }, { id }) =>
    postRevalidate(request, env, ctx, viewer, id, url.origin, changes),
  )

  /* Runs and claims (routes/runs.ts). Not mine(grant): a run is its principal's
     own, an agent's included, and claims are board work, checked by requireBoard. */
  .on("POST", "/api/runs", ({ request, env, viewer, changes }) => postRun(request, env, viewer, changes))
  /* Before /:id, which would take "current". */
  .on("GET", "/api/runs/current", ({ viewer }) => getCurrentRun(viewer))
  .on("POST", "/api/runs/current/news", ({ env, viewer }) => postRunNews(env, viewer))
  .on("GET", "/api/runs/:id", ({ env, viewer }, { id }) => getRun(env, viewer, id))
  .on("POST", "/api/runs/:id/finish", ({ request, env, viewer, changes }, { id }) =>
    postRunFinish(request, env, viewer, id, changes),
  )
  /* What a run is doing (COPL-278): its launcher or heartbeat reports its steps; the task modal reads the holder's. */
  .on("POST", "/api/runs/:id/steps", ({ request, env, viewer, changes }, { id }) => postRunSteps(request, env, viewer, id, changes))
  .on("GET", "/api/tasks/:id/run", ({ env, viewer }, { id }) => getTaskRun(env, viewer, id))
  .on("POST", "/api/tasks/:id/claim", ({ env, viewer, changes }, { id }) => postClaim(env, viewer, id, changes))
  .on("DELETE", "/api/tasks/:id/claim", ({ env, viewer, changes }, { id }) => deleteClaim(env, viewer, id, changes))
  /* A message's claim (COPL-124): only its recipient's runs, like the inbox it sits in. */
  .on("POST", "/api/messages/:id/claim", ({ env, viewer, changes }, { id }) => postMessageClaim(env, viewer, id, changes))
  .on("DELETE", "/api/messages/:id/claim", ({ env, viewer, changes }, { id }) => deleteMessageClaim(env, viewer, id, changes))
  /* Overlap (routes/files.ts): the run holding a task reports the files its work changed, and anyone on the board reads which open tasks share them. */
  .on("PUT", "/api/tasks/:id/files", ({ request, env, viewer, changes }, { id }) =>
    putTaskFiles(request, env, viewer, id, changes),
  )
  .on("GET", "/api/tasks/:id/overlap", ({ env, viewer }, { id }) => getTaskOverlap(env, viewer, id))
  /* The merge lock (routes/mergeLock.ts, COPL-230): one merge at a time per repo, queued by task. */
  .on("POST", "/api/tasks/:id/merge-lock", ({ request, env, viewer, changes }, { id }) => postMergeLock(request, env, viewer, id, changes))
  .on("DELETE", "/api/tasks/:id/merge-lock", ({ request, env, viewer, changes }, { id }) =>
    deleteMergeLock(request, env, viewer, id, changes),
  )
  .on("GET", "/api/tasks/:id/merge-lock", ({ env, viewer }, { id }) => getMergeLock(env, viewer, id))
  /* The pre-merge check (COPL-297): may the calling run merge now. */
  .on("GET", "/api/tasks/:id/merge-check", ({ request, env, viewer }, { id }) => getMergeCheck(request, env, viewer, id))

  .on("POST", "/api/boards/:id/stages", ({ request, env, viewer, changes }, { id }) =>
    postStage(request, env, viewer, id, changes),
  )
  .on("PUT", "/api/boards/:id/stages/order", ({ request, env, viewer, changes }, { id }) =>
    putStageOrder(request, env, viewer, id, changes),
  )
  .on("PATCH", "/api/stages/:id", ({ request, env, viewer, changes }, { id }) =>
    patchStage(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/stages/:id", ({ env, viewer, url, changes }, { id }) => deleteStage(env, viewer, id, url, changes))
  .on("POST", "/api/boards/:id/labels", ({ request, env, viewer, changes }, { id }) =>
    postLabel(request, env, viewer, id, changes),
  )
  .on("PATCH", "/api/labels/:id", ({ request, env, viewer, changes }, { id }) =>
    patchLabel(request, env, viewer, id, changes),
  )
  .on("DELETE", "/api/labels/:id", ({ env, viewer, changes }, { id }) => deleteLabel(env, viewer, id, changes))

  .on("GET", "/api/admin/users", ({ env, viewer }) => getUsers(env, viewer))
  .on("PATCH", "/api/admin/users/:id", ({ request, env, viewer, changes }, { id }) =>
    patchUser(request, env, viewer, id, changes),
  )
  .on("GET", "/api/admin/invites", ({ env, viewer }) => getInvites(env, viewer))
  .on("POST", "/api/admin/invites", ({ request, env, viewer, url, changes }) =>
    postInvite(request, env, viewer, url, changes),
  )
  .on("DELETE", "/api/admin/invites/:id", ({ env, viewer, changes }, { id }) =>
    deleteInvite(env, viewer, id, changes),
  )
  /* The instance's GitHub App (routes/github.ts, githubApp.ts); GitHub's redirect back is /auth/github/callback. */
  .on("GET", "/api/admin/github", ({ env, viewer }) => getAdminGithub(env, viewer))
  .on("POST", "/api/admin/github/manifest", ({ viewer, url }) => postManifest(viewer, url))
  .on("DELETE", "/api/admin/github", ({ env, viewer, changes }) => deleteAdminGithub(env, viewer, changes))
  .on("GET", "/api/admin/files/orphans", ({ env, viewer }) => getOrphans(env, viewer))
  .on("DELETE", "/api/admin/files/orphans", ({ env, viewer }) => deleteOrphans(env, viewer));

interface OpenCtx {
  request: Request;
  env: Env;
  url: URL;
  changes: Changes;
  /** For work after the answer: the GitHub webhook measures drift then (drift.ts). */
  ctx: ExecutionContext;
}

/**
 * The only API routes with no viewer: a box asking to be let in, and polling
 * for the answer with the device code only it holds (routes/device.ts); and
 * GitHub delivering a webhook, signed with the secret only the instance's
 * GitHub App holds (routes/github.ts). Matched before identity is resolved, so
 * a request here never acts as anyone, whatever cookie or token came with it.
 */
const open = new Router<OpenCtx>()
  .on("POST", "/api/device/start", ({ request, env, url, changes }) => postDeviceStart(request, env, url, changes))
  .on("POST", "/api/device/poll", ({ request, env, url, changes }) => postDevicePoll(request, env, url, changes))
  .on("POST", "/api/github", ({ request, env, ctx, changes }) => postWebhook(request, env, ctx, changes));

/**
 * The session rides in a cookie, so a page on another site could make the
 * browser send it. SameSite=Lax already withholds it from cross-site POSTs;
 * this is the second lock: a mutation whose Origin is not ours is refused.
 */
function requireSameOrigin(request: Request, url: URL): void {
  if (request.method === "GET" || request.method === "HEAD") return;
  /* A token is not sent by the browser on its own, so it cannot be forged
     from another site; a tool calling from a browser tab has its own Origin. */
  if (bearerFrom(request)) return;
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) throw new HttpError(403, "Cross-origin request refused");
}

/** The Worker's own responses get the same baseline headers as the pages. */
function withSecurityHeaders(response: Response): Response {
  /* A WebSocket handshake cannot be copied and has no body to protect. */
  if (response.status === 101) return response;
  const out = new Response(response.body, response);
  out.headers.set("x-content-type-options", "nosniff");
  /* Attachments set SAMEORIGIN so the task modal can preview a PDF. */
  if (!out.headers.has("x-frame-options")) out.headers.set("x-frame-options", "DENY");
  out.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (!out.headers.has("content-security-policy")) {
    out.headers.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
  }
  /* So an open tab can tell it is older than this Worker (domain/version.ts). */
  out.headers.set(VERSION_HEADER, VERSION);
  return out;
}

const INVITE_PATH = /^\/auth\/invite\/([A-Za-z0-9_-]{20,})$/;

async function handleAuth(request: Request, env: Env, url: URL): Promise<Response> {
  requireSameOrigin(request, url);
  if (request.method === "GET" && url.pathname === "/auth/google") return startLogin(request, env, null);
  const invite = request.method === "GET" ? INVITE_PATH.exec(url.pathname) : null;
  if (invite) return startLogin(request, env, invite[1]);
  if (request.method === "GET" && url.pathname === "/auth/calendar") return startCalendarConnect(request, env);
  if (request.method === "GET" && url.pathname === "/auth/callback") return finishLogin(request, env);
  if (request.method === "GET" && url.pathname === "/auth/github/callback") return finishGithubApp(request, env);
  if (request.method === "POST" && url.pathname === "/auth/logout") return logout(request, env);
  throw notFound(`No route for ${request.method} ${url.pathname}`);
}

/**
 * One API request as a viewer: the route, then live updates if it worked.
 * /api requests and the MCP tools' in-process calls both come through here,
 * so a read-only token is refused the same way on either path, and so do
 * Desk's tool calls (desk.ts), which import it from here.
 */
export async function runApi(
  env: Env,
  ctx: ExecutionContext,
  request: Request,
  url: URL,
  viewer: Viewer,
  tab: string | null,
): Promise<Response> {
  /* A token revoking itself only takes access away, so a read-only one may too. */
  if (!(request.method === "DELETE" && url.pathname === SELF_REVOKE_PATH)) requireWriteScope(viewer, request.method);
  const changes = new Changes();
  const pending = api.dispatch(request.method, url.pathname, { request, env, viewer, url, changes, ctx });
  if (!pending) throw notFound(`No route for ${request.method} ${url.pathname}`);
  const response = await pending;
  if (response.ok) changes.publish(env, ctx, tab);
  return response;
}

async function handleApi(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  requireSameOrigin(request, url);
  const changes = new Changes();
  const unauthenticated = open.dispatch(request.method, url.pathname, { request, env, url, changes, ctx });
  if (unauthenticated) {
    const response = await unauthenticated;
    if (response.ok) changes.publish(env, ctx, null);
    return response;
  }
  const viewer = await resolveViewer(request, env);
  const run = () => runApi(env, ctx, request, url, viewer, request.headers.get(TAB_HEADER));
  if (!viewer.access) return run();
  ctx.waitUntil(env.DB.batch(touchStatements(env.DB, viewer.access)));
  return asAccess(viewer.access, run);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (isIntegrationPath(url.pathname)) {
      return withSecurityHeaders(
        await handleIntegration(request, env, ctx, url, (req, target, viewer, tab) =>
          runApi(env, ctx, req, target, viewer, tab),
        ),
      );
    }
    const isAuth = url.pathname.startsWith("/auth/");
    if (!isAuth && !url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      return withSecurityHeaders(
        isAuth ? await handleAuth(request, env, url) : await handleApi(request, env, ctx, url),
      );
    } catch (error) {
      return withSecurityHeaders(errorResponse(error));
    }
  },

  /*
   * The cron in wrangler.jsonc: supervised runs gone quiet put their tasks
   * back (COPL-97), agent work stranded in doing goes back to todo on the
   * hour (COPL-260), device requests are tidied, merge locks are tidied
   * (COPL-293), and rows nothing reads any
   * more are deleted (housekeeping.ts, COPL-112), with what was deleted over
   * 30 days ago purged on the hour (purge.ts, COPL-113). The hour is the
   * tick's scheduled time, so a tick that runs late still counts as its own.
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await sweepStaleRuns(env, ctx);
    const changes = new Changes();
    await sweepDeviceRequests(env, changes);
    /* Merge places that no longer stand go, and a turn that has come is said, with nobody writing the lock (COPL-293). */
    await tidyMergeLocks(env.DB, changes);
    const now = new Date(controller.scheduledTime);
    if (hourlyTick(now)) {
      /* Agent work left in doing with nobody on it goes back to todo (COPL-260). */
      await sweepStranded(env, changes, now);
    }
    changes.publish(env, ctx, null);
    await housekeep(env.DB, now);
    /* Deleted tasks and archived boards over 30 days old, files first (COPL-113): hourly, as the keep-window deletes. */
    if (hourlyTick(now)) await purge(env.DB, env.FILES, now);
  },
} satisfies ExportedHandler<Env>;
