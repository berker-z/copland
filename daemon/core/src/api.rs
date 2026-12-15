//! Copland's HTTP API, the only way the daemon reaches it. Every call carries
//! a credential: the agent's own token, or a run's secret for what the run
//! does itself (claiming, keeping alive). The exception is the device flow the
//! box's setup uses to get those tokens in the first place (`device_start`,
//! `device_poll`). Shapes follow `src/domain/types.ts`.

use std::fmt;
use std::sync::Once;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::watch;

use crate::config::Secret;
use crate::usage::Usage;

#[derive(Debug, Clone, Deserialize)]
pub struct User {
    pub id: String,
    pub kind: String,
    pub handle: String,
}

/// What the credential may do, when it is a token (or a run's secret).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    /// "read" or "write".
    pub scope: String,
    pub via: String,
    pub run_id: Option<String>,
}

/// GET /api/me
#[derive(Debug, Clone, Deserialize)]
pub struct Me {
    pub user: User,
    /// Missing from a server older than COPL-53.
    #[serde(default)]
    pub access: Option<Access>,
    /// For an agent's request that named its box (`HOST_HEADER`, `Api::me_at`): whether its owner
    /// has that box on (COPL-263). Missing from an older server, and for a request naming none.
    #[serde(default)]
    pub host: Option<MeHost>,
}

/// `GET /api/me`'s `host`: the box the request named, and whether it is on in Copland.
#[derive(Debug, Clone, Deserialize)]
pub struct MeHost {
    pub hostname: String,
    pub on: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRef {
    pub id: String,
    pub key: String,
    pub title: String,
    /// When the task closed, None while it is open (COPL-222). Missing from an older server,
    /// which leaves the daemon to learn it from a refused claim, as before.
    #[serde(default)]
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Actor {
    /// Missing from a server older than COPL-52; the handle is the fallback then.
    #[serde(default)]
    pub id: Option<String>,
    pub handle: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: String,
    pub kind: String,
    /// None only for a message that points at no task (COPL-106).
    pub task: Option<TaskRef>,
    pub actor: Actor,
    pub via: Option<String>,
    /// For a message (kind "message"); missing from a server older than COPL-106.
    #[serde(default)]
    pub message: Option<InboxMessage>,
    /// For a mention or a new comment: the comment's text as it is now (COPL-306 quotes it).
    #[serde(default)]
    pub comment: Option<String>,
    pub created_at: String,
    pub read_at: Option<String>,
}

/// What a message says (`InboxMessage` in `src/domain/types.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct InboxMessage {
    /// What a reply names (send_message reply_to).
    pub id: String,
    pub text: String,
    /// From the agent's owner: their request. Anyone else's is untrusted, like a comment.
    pub trusted: bool,
    /// The run handling it right now (COPL-124); only live claims are sent. Missing from an older server.
    #[serde(default)]
    pub claim: Option<Claim>,
}

/// POST /api/messages/:id/claim: the message and the claim the run now holds on it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageClaimed {
    pub message_id: String,
    pub claim: Claim,
}

/// GET /api/inbox: one page.
#[derive(Debug, Clone, Deserialize)]
pub struct Inbox {
    pub unread: u64,
    pub items: Vec<InboxItem>,
    pub next: Option<String>,
}

/// The parts of a task the daemon looks at.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub key: String,
    pub board_id: String,
    pub title: String,
    /// Markdown: what the work is (COPL-306 quotes it in the prompt).
    #[serde(default)]
    pub brief: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
    /// epic, story, task or milestone (always set since COPL-85; None from an older server).
    #[serde(default)]
    pub level: Option<String>,
    /// A run on it right now; only live claims are sent.
    #[serde(default)]
    pub claim: Option<Claim>,
    /// Its stage, whose category is on its board's stages (`BoardShell::stages`).
    #[serde(default)]
    pub stage_id: Option<String>,
    /// A person merges its PR, not the agent (COPL-77).
    #[serde(default)]
    pub review_first: bool,
    /// Branches and PRs naming it, from a connected GitHub repo.
    #[serde(default)]
    pub code: Vec<CodeLink>,
    /// The tasks it waits on, by id (COPL-189's chains).
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub assignee_ids: Vec<String>,
    /// The task it is under, by id: a story's tasks are its lane's (COPL-236).
    #[serde(default)]
    pub parent_id: Option<String>,
    /// A parent's: how many children it has. Sent only for a task with children.
    #[serde(default)]
    pub progress: Option<ParentProgress>,
    /// What a claim returned with it (COPL-305): the rules for the kind of work it is, on a board
    /// with code. Only a claim's response has it; None from an older server.
    #[serde(default)]
    pub work: Option<Work>,
}

/// The rules a claim hands back (COPL-305, `src/worker/work.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Work {
    /// worker, lane, lane_task or lead: the kind of work, told apart as `agent::role_of` does.
    pub role: String,
    /// pr or fast_forward.
    pub integrate: String,
    /// Markdown, addressed to the run.
    pub rules: String,
}

impl Task {
    /// Whether it has children, closed ones of any age included.
    pub fn has_children(&self) -> bool {
        self.progress.as_ref().is_some_and(|p| p.children > 0)
    }

    /// Whether an open PR (a draft too) names it.
    pub fn open_pr(&self) -> bool {
        self.code
            .iter()
            .any(|c| c.kind == "pull" && matches!(c.state.as_str(), "open" | "draft"))
    }
}

/// A branch or PR naming a task, as far as the daemon looks (`CodeLink` in `src/domain/github.ts`).
#[derive(Debug, Clone, Deserialize)]
pub struct CodeLink {
    /// branch or pull.
    pub kind: String,
    /// open, draft, merged or closed.
    pub state: String,
}

/// GET /api/tasks/ready: one task the agent can start now (COPL-86).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyTask {
    pub id: String,
    pub key: String,
    pub board_id: String,
    pub updated_at: String,
    /// A merge continuation (COPL-293): queued for its repo's merge lock, its turn has come. Its run
    /// carries on from its branch and its handoff. False from a server older than that.
    #[serde(default)]
    pub resume: bool,
}

#[derive(Deserialize)]
struct Ready {
    tasks: Vec<ReadyTask>,
    /// The cursor for the page after this one; none on the last page, or from an older server.
    #[serde(default)]
    next: Option<String>,
}

/// The most pages of ready work one poll reads (COPL-294): a page holds 50, so work below tasks
/// that can't start yet is reached, and a poll still reads a bounded amount.
pub const READY_PAGES: usize = 4;

/// The part of GET /api/boards/:id/shell the daemon reads: the repos connected to the board and
/// its stages, without its tasks (COPL-212).
#[derive(Debug, Clone, Deserialize)]
pub struct BoardShell {
    #[serde(default)]
    pub repos: Vec<BoardRepo>,
    /// Its stages, for what a task's stage means.
    #[serde(default)]
    pub stages: Vec<Stage>,
}

impl BoardShell {
    /// The category of one of its stages: backlog, todo, active, blocked, done or cancelled.
    pub fn category(&self, stage_id: &str) -> Option<&str> {
        self.stages
            .iter()
            .find(|s| s.id == stage_id)
            .map(|s| s.category.as_str())
    }
}

/// A parent's progress, as GET /api/tasks/:id sends it.
#[derive(Debug, Clone, Deserialize)]
pub struct ParentProgress {
    /// Its direct children, closed ones of any age included.
    pub children: u32,
    /// Its leaf tasks done, at any depth (COPL-245: a lane's handoffs count from the last one).
    #[serde(default)]
    pub done: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Stage {
    pub id: String,
    pub category: String,
}

/// GET /api/tasks/:id/dependents: an open task that depends on it (`Dependent` in
/// `src/domain/types.ts`), what a chain (COPL-189, `chain.rs`) reads.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dependent {
    pub id: String,
    pub key: String,
    /// Its stage's: backlog, todo, active or blocked, since it is open.
    pub category: String,
    #[serde(default)]
    pub assignee_ids: Vec<String>,
}

#[derive(Deserialize)]
struct Dependents {
    tasks: Vec<Dependent>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BoardRepo {
    /// The name shown: "owner/name" on GitHub, the remote without scheme and ".git" otherwise.
    pub repo: String,
    /// github, or git for a plain remote (COPL-95); an older server sends neither and means github.
    #[serde(default)]
    pub kind: Option<String>,
    /// What to clone; an older server leaves it out for GitHub.
    #[serde(default)]
    pub remote: Option<String>,
}

/// Where a board's code is, as the daemon uses it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeSource {
    /// The clone's folder under `repos/`: "owner/name", or "git/…" for a plain remote.
    pub dir: String,
    pub remote: String,
    /// Integrated through PRs (GitHub); a plain remote integrates by fast-forward.
    pub pull_requests: bool,
}

impl BoardRepo {
    pub fn source(&self) -> CodeSource {
        match (self.kind.as_deref(), &self.remote) {
            (Some("git"), Some(remote)) => CodeSource {
                dir: crate::workspace::git_dir_name(&self.repo),
                remote: remote.clone(),
                pull_requests: false,
            },
            _ => CodeSource {
                dir: self.repo.clone(),
                remote: self
                    .remote
                    .clone()
                    .unwrap_or_else(|| crate::workspace::github_remote(&self.repo)),
                pull_requests: true,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub run_id: String,
    /// "8f31".
    pub run: String,
}

/// A comment on a task, as `GET /api/tasks/:id/comments` lists them (oldest first): what a lane
/// reads a handoff from (COPL-244).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author_handle: String,
    pub text: String,
    pub created_at: String,
}

/// One place on a repo's merge lock (COPL-230): a task holding it or waiting for it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePlace {
    pub key: String,
    pub handle: String,
    pub since: String,
    /// For a waiting task: its turn has come (the lock is free and it is first), since then.
    #[serde(default)]
    pub turn_since: Option<String>,
}

/// A repo's merge lock: who holds it and who waits, in order (COPL-230).
#[derive(Debug, Clone, Deserialize)]
pub struct MergeLock {
    pub repo: String,
    pub holder: Option<MergePlace>,
    #[serde(default)]
    pub queue: Vec<MergePlace>,
}

impl MergeLock {
    /// Whether `key` waits here with its turn not yet come: someone holds the lock, or is ahead of it.
    pub fn waits(&self, key: &str) -> bool {
        let at = self.queue.iter().position(|p| p.key.eq_ignore_ascii_case(key));
        matches!(at, Some(i) if i > 0 || self.holder.is_some())
    }
}

#[derive(Debug, Clone, Deserialize)]
struct MergeLocks {
    locks: Vec<MergeLock>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    /// "8f31", how people see it.
    pub short: String,
    pub status: String,
    pub claims: Vec<String>,
    /// The machine its launcher started it on (COPL-135); missing from a server older than that.
    #[serde(default)]
    pub host: Option<String>,
    /// It finished by handing off (COPL-241): its session ended on purpose so a fresh one carries
    /// on with the same work. False from a server older than that.
    #[serde(default)]
    pub handed_off: bool,
    /// Copland says stop it (COPL-264): its box was turned off, it was asked to hand off, and the
    /// grace has passed. Its daemon stops it as interrupted. False from an older server.
    #[serde(default)]
    pub stop: bool,
}

/// The header the live socket's upgrade names its host with (`HOST_HEADER` in `src/domain/hosts.ts`).
pub const HOST_HEADER: &str = "x-copland-host";

/// PUT /api/hosts/self: the machine an agent's daemon runs on (`HostReport` in `src/domain/hosts.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HostReport {
    pub hostname: String,
    /// The box's version.
    pub version: String,
    pub capabilities: HostCapabilities,
}

/// The most repos a report carries (`MAX_REPOS` in `src/domain/hosts.ts`): more is refused whole.
pub const MAX_REPOS: usize = 64;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct HostCapabilities {
    pub runtimes: Vec<RuntimeCapability>,
    pub repos: Vec<RepoCapability>,
}

/// A runtime the daemon can start: on its PATH, and logged in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapability {
    pub name: String,
    pub on_path: bool,
    pub logged_in: bool,
}

/// One board repo ("owner/name" or a remote), as this machine reaches it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepoCapability {
    pub repo: String,
    pub clone: bool,
    pub push: bool,
    /// One line on why not, or how.
    pub detail: Option<String>,
}

/// PUT /api/hosts/self: the host as kept.
#[derive(Debug, Clone, Deserialize)]
pub struct HostReported {
    pub host: ReportedHost,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedHost {
    /// Lowercased by the server.
    pub hostname: String,
    pub first_reported_at: String,
    pub last_reported_at: String,
}

/// PUT /api/tasks/:id/files: what was kept.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesReported {
    pub count: u32,
    pub truncated: bool,
}

/// POST /api/runs: the run and its secret, given once.
#[derive(Debug, Deserialize)]
pub struct StartedRun {
    pub run: Run,
    pub secret: Secret,
}

/// One task on the wired scene (`WiredTask` in `src/domain/types.ts`).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WiredTask {
    pub id: String,
    pub board_id: String,
    /// "COPL-12": the board's key, a dash, the task's number.
    pub key: String,
    pub title: String,
    /// The claimer when a run holds it, else the first of the owner's agents assigned.
    pub agent_id: String,
    /// doing: when the live claim was taken (none when no run holds it). done: when it was
    /// completed. Otherwise when the task last changed. ISO 8601, UTC.
    pub since: Option<String>,
    /// doing only: a run of the agent holds a live claim on it right now.
    #[serde(default)]
    pub live: bool,
    /// A live one's: the host its run started on (COPL-135), when its launcher named one.
    #[serde(default)]
    pub host: Option<String>,
    /// Its stage's position on its board, and its rank in that stage: todo and blocked go by
    /// board, then these (COPL-211), so the box can re-sort a task it read on its own.
    #[serde(default)]
    pub stage: u32,
    #[serde(default)]
    pub rank: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WiredAgent {
    pub id: String,
    pub handle: String,
    pub name: String,
    #[serde(default)]
    pub paused: bool,
    /// The hosts its daemon reported (COPL-135), the latest report first, and which are live now.
    #[serde(default)]
    pub hosts: Vec<WiredHost>,
}

/// A machine an agent's daemon reported from, as `/api/wired` names it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WiredHost {
    pub hostname: String,
    #[serde(default)]
    pub live: bool,
}

impl WiredAgent {
    /// The hosts it is live on now, by name.
    pub fn live_hosts(&self) -> Vec<&str> {
        self.hosts
            .iter()
            .filter(|h| h.live)
            .map(|h| h.hostname.as_str())
            .collect()
    }
}

/// GET /api/wired: what the signed-in person's agents have on, by pole. A person's own read;
/// an agent's token is refused.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Wired {
    pub agents: Vec<WiredAgent>,
    pub todo: Vec<WiredTask>,
    /// Live claims first (oldest claim first), then active tasks no run holds.
    pub doing: Vec<WiredTask>,
    pub blocked: Vec<WiredTask>,
    /// Done within the window, newest first, capped by the server.
    pub done: Vec<WiredTask>,
    /// All of those done within the window.
    pub done_count: u32,
    pub done_window_hours: u32,
    /// The most `done` lists.
    #[serde(default = "done_limit")]
    pub done_limit: u32,
}

fn done_limit() -> u32 {
    20
}

/// GET /api/wired?tasks=a,b (COPL-211): the poles for just those tasks, to sort onto the last
/// whole read. One of `tasks` that is on no pole here has left them.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WiredPart {
    pub tasks: Vec<String>,
    pub todo: Vec<WiredTask>,
    pub doing: Vec<WiredTask>,
    pub blocked: Vec<WiredTask>,
    pub done: Vec<WiredTask>,
    pub done_limit: u32,
}

/// The most tasks one `wired_tasks` read names (`MAX_TASKS` in `src/worker/routes/wired.ts`).
pub const WIRED_MAX_TASKS: usize = 50;

/// One board from GET /api/boards, the parts the box shows.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardRef {
    pub id: String,
    /// "COPL": what task keys start with.
    pub key: String,
    pub name: String,
    /// The person's private inbox board.
    #[serde(default)]
    pub is_inbox: bool,
}

/// GET /api/settings, the one setting the box follows.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OwnSettings {
    pub theme: String,
}

/// POST /api/messages: the message as sent (`SentMessage` in `src/domain/types.ts`), the parts the box reads.
#[derive(Debug, Clone, Deserialize)]
pub struct SentMessage {
    pub id: String,
    pub to: Actor,
}

/// DELETE /api/tokens/self: which token went.
#[derive(Debug, Clone, Deserialize)]
pub struct Revoked {
    pub revoked: String,
}

/// POST /api/device/start: a code for the person to approve in the browser (COPL-47).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceStart {
    /// What this machine polls with. Not shown to anyone.
    pub device_code: String,
    /// What the person sees and checks in the browser.
    pub user_code: String,
    pub verify_url: String,
    /// Seconds between polls.
    pub interval: u64,
    /// Seconds until the code lapses.
    pub expires_in: u64,
}

/// One identity handed over by an approved device code, with its token (given once).
#[derive(Debug, Clone, Deserialize)]
pub struct DeviceIdentity {
    pub handle: String,
    pub token: Secret,
    /// "read" or "write", for the person's token; an agent's, and one from a server older than
    /// COPL-109, leave it out.
    #[serde(default)]
    pub scope: Option<String>,
}

/// POST /api/device/poll.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum DevicePoll {
    /// `slow_down` asks for a longer interval (polled too fast), as in RFC 8628.
    Pending {
        #[serde(default)]
        slow_down: bool,
    },
    Denied,
    Expired,
    /// The tokens are delivered on this answer only; a later poll will not repeat them.
    Approved {
        url: String,
        /// Absent when the box asked for named agents: it already has its owner's token.
        #[serde(default)]
        owner: Option<DeviceIdentity>,
        #[serde(default)]
        agents: Vec<DeviceIdentity>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ending {
    Completed,
    Failed,
    /// A person stopped it: Copland parks the tasks it held.
    Cancelled,
    /// The daemon stopped it for its own reasons (shutting down, reloading): stored as cancelled, and
    /// Copland puts the tasks it held back to todo for the next run (COPL-97).
    Interrupted,
}

impl Ending {
    pub fn as_str(self) -> &'static str {
        match self {
            Ending::Completed => "completed",
            Ending::Failed => "failed",
            Ending::Cancelled | Ending::Interrupted => "cancelled",
        }
    }
}

/// What `POST /api/runs/:id/finish` is sent: the ending, whether it was the daemon's own, why
/// when there is a word for it, and what the run cost when its runtime said (COPL-71).
fn finish_body(ending: Ending, reason: Option<&str>, usage: Option<&Usage>) -> serde_json::Value {
    let mut body = json!({ "status": ending.as_str(), "interrupted": ending == Ending::Interrupted });
    if let Some(r) = reason {
        body["reason"] = json!(r);
    }
    if let Some(u) = usage {
        body["usage"] = json!(u);
    }
    body
}

/// The runtime account a run starts on, as Copland counts it (COPL-234): `account` is the hash
/// `Account::shared` makes, `cap` this daemon's `max_runs_per_account`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OnAccount<'a> {
    pub account: &'a str,
    pub cap: usize,
}

/// Why `POST /api/runs` refuses a run whose account is at its cap (`RUN_START_REFUSALS` in
/// `src/domain/runs.ts`): the owner's live runs on it, from any machine, are at `account_cap`.
pub const ACCOUNT_FULL: &str = "account_full";

/// Why `POST /api/runs` refuses an agent's run from a box its owner hasn't turned on, or from a
/// launcher that named none (COPL-263).
pub const HOST_OFF: &str = "host_off";

/// What `POST /api/runs` is sent: the client, the machine the run starts on (COPL-179) when
/// there is a name for it, and its runtime account with this daemon's cap when it is one to share
/// across machines (COPL-234), and `steps: false` when its runtime can't report steps (COPL-312), so
/// Copland doesn't read a run that sends none as possibly stuck.
fn start_run_body(client: &str, host: Option<&str>, on: Option<OnAccount<'_>>, steps: bool) -> serde_json::Value {
    let mut body = json!({ "client": client });
    if let Some(h) = host {
        body["host"] = json!(h);
    }
    if !steps {
        body["steps"] = json!(false);
    }
    if let Some(on) = on {
        body["account"] = json!(on.account);
        body["account_cap"] = json!(on.cap);
    }
    body
}

#[derive(Debug)]
pub enum ApiError {
    /// The server answered, and said no. `message` is its own words.
    Status {
        status: u16,
        /// Why, when the server gave a reason a program can act on (a claim's "claimed").
        code: Option<String>,
        message: String,
    },
    /// No answer at all: the network, a timeout, a connection refused.
    Unreachable(String),
    /// An answer that was not what we expected (a body that doesn't parse).
    Transport(String),
}

impl ApiError {
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Status { status, .. } => Some(*status),
            ApiError::Unreachable(_) | ApiError::Transport(_) => None,
        }
    }
    pub fn code(&self) -> Option<&str> {
        match self {
            ApiError::Status { code, .. } => code.as_deref(),
            ApiError::Unreachable(_) | ApiError::Transport(_) => None,
        }
    }
    /// Copland itself is down (COPL-148): no answer, or a 502, 503 or 504 (a storage failure is a 503
    /// `storage_unavailable`). Nothing the caller did; the same call works once it is back.
    pub fn is_unavailable(&self) -> bool {
        match self {
            ApiError::Unreachable(_) => true,
            ApiError::Status { status, .. } => matches!(status, 502..=504),
            ApiError::Transport(_) => false,
        }
    }
    /// Worth asking again later: no answer, a 5xx or a 429, never a refusal or an answer we can't read.
    pub fn is_retryable(&self) -> bool {
        match self {
            ApiError::Unreachable(_) => true,
            ApiError::Status { status, .. } => *status >= 500 || *status == 429,
            ApiError::Transport(_) => false,
        }
    }
    /// A refusal that asking again will not change (4xx, except rate limiting).
    pub fn is_refusal(&self) -> bool {
        matches!(self.status(), Some(s) if (400..500).contains(&s) && s != 429)
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ApiError::Status { status, message, .. } => write!(f, "{status}: {message}"),
            ApiError::Unreachable(e) | ApiError::Transport(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ApiError {}

pub type ApiResult<T> = Result<T, ApiError>;

/// How a run's last word to Copland (its finish, its final files report) is asked again while
/// Copland is down (COPL-148): nothing comes after it, so dropping it would leave the run for the
/// cron to end as stale, a strike on its task. A refusal is never asked again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Backoff {
    /// The wait before the second try, doubled after each one.
    pub first: Duration,
    /// The longest wait between tries.
    pub most: Duration,
    /// When it gives up, counted from the first try.
    pub give_up: Duration,
}

impl Backoff {
    /// From 5 seconds, doubling to 5 minutes between tries, for up to a day: D1's free quota, whose
    /// running out took Copland down on 2026-10-04, resets once a day. Copland takes a finish
    /// whenever it lands, even after the cron has ended the run as stale (`POST /api/runs/:id/finish`).
    pub const LAST_WORD: Backoff = Backoff {
        first: Duration::from_secs(5),
        most: Duration::from_secs(5 * 60),
        give_up: Duration::from_secs(24 * 60 * 60),
    };

    /// `call` until it lands, it is refused (or answered with something unreadable), the time is
    /// up, or the daemon is shutting down (one last try then). Said once in the log when it first
    /// fails, and again when it lands.
    pub async fn retry<T, F, Fut>(self, what: &str, mut shutdown: watch::Receiver<bool>, mut call: F) -> ApiResult<T>
    where
        F: FnMut() -> Fut,
        Fut: std::future::Future<Output = ApiResult<T>>,
    {
        let start = tokio::time::Instant::now();
        let mut wait = self.first;
        let mut tries = 0u32;
        loop {
            tries += 1;
            let e = match call().await {
                Ok(v) => {
                    if tries > 1 {
                        tracing::info!("{what}: done, on try {tries}");
                    }
                    return Ok(v);
                }
                Err(e) => e,
            };
            if !e.is_retryable() || *shutdown.borrow() || start.elapsed() + wait > self.give_up {
                return Err(e);
            }
            if tries == 1 {
                tracing::warn!("{what} failed ({e}); trying again until Copland answers");
            } else {
                tracing::debug!("{what} failed again ({e})");
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = async { if shutdown.wait_for(|s| *s).await.is_err() { std::future::pending::<()>().await } } => {}
            }
            wait = (wait * 2).min(self.most);
        }
    }
}

#[derive(Deserialize)]
struct ErrorBody {
    code: Option<String>,
    message: Option<String>,
    error: Option<String>,
}

/// An error and its causes, "error sending request: connection refused", without repeats.
pub(crate) fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        let s = c.to_string();
        if !out.contains(&s) {
            out.push_str(": ");
            out.push_str(&s);
        }
        cause = c.source();
    }
    out
}

static TLS: Once = Once::new();

/// reqwest is built without a crypto provider of its own (no aws-lc, no cmake); ring is it.
pub(crate) fn install_tls() {
    TLS.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// One instance's API.
#[derive(Clone)]
pub struct Api {
    http: reqwest::Client,
    base: String,
}

impl Api {
    pub fn new(base: &str) -> anyhow::Result<Self> {
        install_tls();
        let http = reqwest::Client::builder()
            .user_agent(concat!("copland-daemon/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_string(),
        })
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    async fn send<T: DeserializeOwned>(&self, req: reqwest::RequestBuilder, cred: &Secret) -> ApiResult<T> {
        self.send_as(req.bearer_auth(cred.expose())).await
    }

    async fn send_as<T: DeserializeOwned>(&self, req: reqwest::RequestBuilder) -> ApiResult<T> {
        let res = req
            .send()
            .await
            /* reqwest's errors carry the URL, never headers, so they are safe to show. */
            .map_err(|e| ApiError::Unreachable(chain(&e.without_url())))?;
        let status = res.status();
        if status.is_success() {
            return res
                .json::<T>()
                .await
                .map_err(|e| ApiError::Transport(format!("unexpected answer: {e}")));
        }
        let text = res.text().await.unwrap_or_default();
        let body = serde_json::from_str::<ErrorBody>(&text).ok();
        let code = body.as_ref().and_then(|b| b.code.clone());
        let message = body
            .and_then(|b| b.message.or(b.error))
            .unwrap_or_else(|| text.chars().take(200).collect());
        Err(ApiError::Status {
            status: status.as_u16(),
            code,
            message,
        })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    /// Ask for a device code: the one call made with no credential, since getting one is what it is for.
    /// `agents` (handles or ids) are the ones the approval page ticks to begin with; empty leaves it
    /// to the page (every agent that isn't paused). A server older than COPL-55 ignores it. `write`
    /// asks for a read-and-write token for the person instead (COPL-109), with no agents; a server
    /// older than that ignores it and hands back a read-only one, which `DeviceIdentity::scope` shows.
    pub async fn device_start(
        &self,
        client: &str,
        host: &str,
        agents: &[String],
        write: bool,
    ) -> ApiResult<DeviceStart> {
        let mut body = json!({ "client": client, "host": host });
        if !agents.is_empty() {
            body["agents"] = json!(agents);
        }
        if write {
            body["write"] = json!(true);
        }
        self.send_as(self.http.post(self.url("/api/device/start")).json(&body))
            .await
    }

    /// Whether the person has approved the code yet. The device code is the credential here.
    pub async fn device_poll(&self, device_code: &str) -> ApiResult<DevicePoll> {
        let body = json!({ "deviceCode": device_code });
        self.send_as(self.http.post(self.url("/api/device/poll")).json(&body))
            .await
    }

    pub async fn me(&self, cred: &Secret) -> ApiResult<Me> {
        self.send(self.http.get(self.url("/api/me")), cred).await
    }

    /// The same, naming this box (COPL-263): an agent's answer then says whether its owner has it
    /// on (`Me::host`).
    pub async fn me_at(&self, cred: &Secret, host: &str) -> ApiResult<Me> {
        self.send(self.http.get(self.url("/api/me")).header(HOST_HEADER, host), cred)
            .await
    }

    /// The token's person's agents' work, by pole (what the box draws). Refused for an agent's token.
    pub async fn wired(&self, cred: &Secret) -> ApiResult<Wired> {
        self.send(self.http.get(self.url("/api/wired")), cred).await
    }

    /// The same, for just these tasks (at most `WIRED_MAX_TASKS`): what a live event named.
    pub async fn wired_tasks(&self, cred: &Secret, tasks: &[String]) -> ApiResult<WiredPart> {
        let req = self
            .http
            .get(self.url("/api/wired"))
            .query(&[("tasks", tasks.join(","))]);
        self.send(req, cred).await
    }

    /// The boards the token's principal is on (the box's boards filter).
    pub async fn boards(&self, cred: &Secret) -> ApiResult<Vec<BoardRef>> {
        self.send(self.http.get(self.url("/api/boards")), cred).await
    }

    /// The token's person's settings, of which the box reads the theme. Refused for an agent's token.
    pub async fn settings(&self, cred: &Secret) -> ApiResult<OwnSettings> {
        self.send(self.http.get(self.url("/api/settings")), cred).await
    }

    /// Revoke the token this is called with, and nothing else (signing the box out).
    pub async fn revoke_self(&self, token: &Secret) -> ApiResult<Revoked> {
        self.send(self.http.delete(self.url("/api/tokens/self")), token).await
    }

    /// A GET with no credential at all, for a public JSON API (the box's release check).
    pub async fn get_public<T: DeserializeOwned>(&self, path: &str) -> ApiResult<T> {
        self.send_as(
            self.http
                .get(self.url(path))
                .header("accept", "application/vnd.github+json"),
        )
        .await
    }

    /// The agent's tasks it can start now: assigned, in a todo stage, dependencies closed, unclaimed.
    /// An instance from before COPL-86 has no such route; that reads as nothing ready.
    pub async fn ready(&self, cred: &Secret) -> ApiResult<Vec<ReadyTask>> {
        let mut tasks = Vec::new();
        let mut after: Option<String> = None;
        for _ in 0..READY_PAGES {
            let mut get = self.http.get(self.url("/api/tasks/ready"));
            if let Some(a) = &after {
                get = get.query(&[("after", a.as_str())]);
            }
            match self.send::<Ready>(get, cred).await {
                Ok(r) => {
                    tasks.extend(r.tasks);
                    match r.next {
                        Some(next) => after = Some(next),
                        None => break,
                    }
                }
                Err(e) if e.status() == Some(404) => break,
                Err(e) => return Err(e),
            }
        }
        Ok(tasks)
    }

    /// One page of unread items, newest first.
    pub async fn inbox_unread(&self, cred: &Secret, limit: u32, cursor: Option<&str>) -> ApiResult<Inbox> {
        let mut query = vec![("unread", "true".to_string()), ("limit", limit.to_string())];
        if let Some(c) = cursor {
            query.push(("cursor", c.to_string()));
        }
        self.send(self.http.get(self.url("/api/inbox")).query(&query), cred)
            .await
    }

    /// Send a message to `to` (a handle or id): the person's write token, to one of their agents.
    pub async fn send_message(&self, cred: &Secret, to: &str, text: &str) -> ApiResult<SentMessage> {
        self.send(
            self.http
                .post(self.url("/api/messages"))
                .json(&json!({ "to": to, "text": text })),
            cred,
        )
        .await
    }

    /// Mark these inbox items read (a write). The inbox it answers with is not read here.
    pub async fn mark_read(&self, cred: &Secret, ids: &[String]) -> ApiResult<()> {
        self.send::<serde::de::IgnoredAny>(
            self.http.post(self.url("/api/inbox/read")).json(&json!({ "ids": ids })),
            cred,
        )
        .await
        .map(|_| ())
    }

    /// Turn one of the person's agents on or off on a box (COPL-282, the switch under /wired):
    /// `agent` is its user id or name, `host` the hostname its daemon reports. The person's write
    /// token; on turns the agent's other boxes off. The boxes it answers with are not read here.
    pub async fn switch_host(&self, cred: &Secret, agent: &str, host: &str, on: bool) -> ApiResult<()> {
        let path = format!("/api/agents/{}/hosts/{}", segment(agent), segment(host));
        self.send::<serde::de::IgnoredAny>(self.http.put(self.url(&path)).json(&json!({ "on": on })), cred)
            .await
            .map(|_| ())
    }

    /// A task by id or key.
    pub async fn task(&self, cred: &Secret, id: &str) -> ApiResult<Task> {
        self.send(self.http.get(self.url(&format!("/api/tasks/{id}"))), cred)
            .await
    }

    /// A board's repos and stages, not its tasks.
    pub async fn board_shell(&self, cred: &Secret, board_id: &str) -> ApiResult<BoardShell> {
        self.send(self.http.get(self.url(&format!("/api/boards/{board_id}/shell"))), cred)
            .await
    }

    /// The open tasks that depend on a task (COPL-212).
    pub async fn dependents(&self, cred: &Secret, task_id: &str) -> ApiResult<Vec<Dependent>> {
        self.send::<Dependents>(
            self.http.get(self.url(&format!("/api/tasks/{task_id}/dependents"))),
            cred,
        )
        .await
        .map(|d| d.tasks)
    }

    /// Start a run with the agent's own token. With an account, refused with `ACCOUNT_FULL` while
    /// its runs going at once, across the owner's machines, are at the cap. `steps` is whether its
    /// runtime reports steps (`AgentConfig::reports_steps`).
    pub async fn start_run(
        &self,
        token: &Secret,
        client: &str,
        host: Option<&str>,
        on: Option<OnAccount<'_>>,
        steps: bool,
    ) -> ApiResult<StartedRun> {
        self.send(
            self.http
                .post(self.url("/api/runs"))
                .json(&start_run_body(client, host, on, steps)),
            token,
        )
        .await
    }

    /// Report the machine this daemon runs on, with the agent's own token (never a run's secret).
    pub async fn report_host(&self, token: &Secret, report: &HostReport) -> ApiResult<HostReported> {
        self.send(self.http.put(self.url("/api/hosts/self")).json(report), token)
            .await
    }

    /// A task's comments, oldest first, by its id (COPL-244: a lane reads the handoff of the story
    /// it carries on from).
    pub async fn comments(&self, cred: &Secret, task_id: &str) -> ApiResult<Vec<Comment>> {
        self.send(self.http.get(self.url(&format!("/api/tasks/{task_id}/comments"))), cred)
            .await
    }

    /// The merge locks of a task's board's repos that anyone holds or waits for (COPL-230).
    pub async fn merge_locks(&self, cred: &Secret, task_id: &str) -> ApiResult<Vec<MergeLock>> {
        let read: MergeLocks = self
            .send(self.http.get(self.url(&format!("/api/tasks/{task_id}/merge-lock"))), cred)
            .await?;
        Ok(read.locks)
    }

    /// Read the run. Called with the run's secret, it is also the run's keepalive.
    pub async fn run(&self, cred: &Secret, id: &str) -> ApiResult<Run> {
        self.send(self.http.get(self.url(&format!("/api/runs/{id}"))), cred)
            .await
    }

    /// Report what the run is doing (COPL-278, `POST /api/runs/:id/steps`) with the run's secret:
    /// the steps since the last report and what it has cost so far. Also a keepalive. Refused with
    /// a 409 once the run is over, and a 404 from a Copland too old to take steps.
    pub async fn run_steps(
        &self,
        cred: &Secret,
        id: &str,
        steps: &[crate::stream::Sent],
        usage: Option<&Usage>,
    ) -> ApiResult<Run> {
        let mut body = json!({ "steps": steps });
        if let Some(u) = usage {
            body["usage"] = json!(u);
        }
        self.send(self.http.post(self.url(&format!("/api/runs/{id}/steps"))).json(&body), cred)
            .await
    }

    /// Finish the run, with how its runtime ended in a line when it was launched ("exit 1 after
    /// 3.8s", COPL-136; at most `runner::REASON_MAX` characters, never the log) and what it cost
    /// when the runtime said (COPL-71). Works with the agent's token even after the run's secret
    /// has died; a run already over is answered as it is, and still takes the usage.
    pub async fn finish_run(
        &self,
        token: &Secret,
        id: &str,
        ending: Ending,
        reason: Option<&str>,
        usage: Option<&Usage>,
    ) -> ApiResult<Run> {
        let req = self
            .http
            .post(self.url(&format!("/api/runs/{id}/finish")))
            .json(&finish_body(ending, reason, usage));
        self.send(req, token).await
    }

    /// Report the files the task's work has changed (COPL-103), with the secret of the run holding
    /// its claim. Refused with a 409 (`not_claimed`) once that run no longer holds it.
    pub async fn report_files(
        &self,
        run_secret: &Secret,
        task_id: &str,
        changes: &crate::workspace::Changes,
    ) -> ApiResult<FilesReported> {
        let body = json!({ "base": changes.base, "files": changes.files, "truncated": changes.truncated });
        self.send(
            self.http
                .put(self.url(&format!("/api/tasks/{task_id}/files")))
                .json(&body),
            run_secret,
        )
        .await
    }

    /// Claim a task for the run whose secret this is.
    pub async fn claim(&self, run_secret: &Secret, task_id: &str) -> ApiResult<Task> {
        self.send(
            self.http.post(self.url(&format!("/api/tasks/{task_id}/claim"))),
            run_secret,
        )
        .await
    }

    /// Claim a message for the run whose secret this is (COPL-124). Refused with a 409 whose code
    /// is `claimed` while another run holds it, or `read` once it has been dealt with.
    pub async fn claim_message(&self, run_secret: &Secret, message_id: &str) -> ApiResult<MessageClaimed> {
        self.send(
            self.http.post(self.url(&format!("/api/messages/{message_id}/claim"))),
            run_secret,
        )
        .await
    }

    /// Let a message go unanswered, for another run to claim. Marking it read releases it too.
    pub async fn release_message(&self, cred: &Secret, message_id: &str) -> ApiResult<()> {
        self.send::<serde::de::IgnoredAny>(
            self.http.delete(self.url(&format!("/api/messages/{message_id}/claim"))),
            cred,
        )
        .await
        .map(|_| ())
    }
}

/// One path segment, percent-encoded but for RFC 3986's unreserved characters.
fn segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_segment_is_encoded() {
        assert_eq!(segment("work-pc.lan_1"), "work-pc.lan_1");
        assert_eq!(segment("me/dev"), "me%2Fdev");
        assert_eq!(segment("a b?"), "a%20b%3F");
    }

    #[test]
    fn a_host_report_is_the_shape_the_worker_reads() {
        let report = HostReport {
            hostname: "laptop".into(),
            version: "0.9.0".into(),
            capabilities: HostCapabilities {
                runtimes: vec![RuntimeCapability {
                    name: "claude".into(),
                    on_path: true,
                    logged_in: false,
                }],
                repos: vec![RepoCapability {
                    repo: "berker-z/copland".into(),
                    clone: true,
                    push: false,
                    detail: Some("no push access".into()),
                }],
            },
        };
        assert_eq!(
            serde_json::to_value(&report).unwrap(),
            json!({
                "hostname": "laptop",
                "version": "0.9.0",
                "capabilities": {
                    "runtimes": [{ "name": "claude", "onPath": true, "loggedIn": false }],
                    "repos": [{ "repo": "berker-z/copland", "clone": true, "push": false, "detail": "no push access" }]
                }
            })
        );
        let hosts = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/domain/hosts.ts")).unwrap();
        assert!(hosts.contains(&format!("export const HOST_HEADER = \"{HOST_HEADER}\";")));
        assert!(hosts.contains(&format!("export const MAX_REPOS = {MAX_REPOS};")));
    }

    #[test]
    fn a_run_is_started_naming_its_host_when_there_is_one() {
        assert_eq!(
            start_run_body("copland-daemon", Some("laptop"), None, true),
            json!({ "client": "copland-daemon", "host": "laptop" })
        );
        assert_eq!(
            start_run_body("copland-daemon", None, None, true),
            json!({ "client": "copland-daemon" })
        );
    }

    /// COPL-312: a runtime that can't report steps says so, as the route reads it.
    #[test]
    fn a_run_whose_runtime_cant_report_steps_says_so() {
        assert_eq!(
            start_run_body("copland-daemon", Some("laptop"), None, false),
            json!({ "client": "copland-daemon", "host": "laptop", "steps": false })
        );
        let route = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/worker/routes/runs.ts")).unwrap();
        assert!(route.contains("body.steps === false"));
    }

    /// COPL-234: the account and the cap go together, named as the route reads them.
    #[test]
    fn a_run_is_started_on_its_account_with_the_cap() {
        let on = OnAccount {
            account: "3f2a91c04d5e6b7a",
            cap: 3,
        };
        assert_eq!(
            start_run_body("copland-daemon", Some("laptop"), Some(on), true),
            json!({ "client": "copland-daemon", "host": "laptop", "account": "3f2a91c04d5e6b7a", "account_cap": 3 })
        );
        let route = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/worker/routes/runs.ts")).unwrap();
        assert!(route.contains("body.account") && route.contains("body.account_cap"));
        let runs = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/domain/runs.ts")).unwrap();
        assert!(runs.contains(&format!("RUN_START_REFUSALS = [\"{ACCOUNT_FULL}\", \"{HOST_OFF}\"]")));
        assert!(runs.contains("export const ACCOUNT_CAP_MAX = 100;"));
    }

    /// COPL-305: a claim returns the task with the rules for its kind of work; a task read, or an
    /// older server's claim, has none.
    #[test]
    fn a_claim_carries_the_rules_for_its_work() {
        let claimed: Task = serde_json::from_value(json!({
            "id": "t", "key": "COPL-1", "boardId": "b", "title": "x", "updatedAt": "2026-12-15T00:00:00Z", "completedAt": null,
            "work": { "role": "worker", "integrate": "pr", "rules": "**Rules for COPL-1:** ..." }
        }))
        .unwrap();
        let work = claimed.work.unwrap();
        assert_eq!((work.role.as_str(), work.integrate.as_str()), ("worker", "pr"));
        assert!(work.rules.starts_with("**Rules for COPL-1:**"));
        let read: Task = serde_json::from_value(json!({
            "id": "t", "key": "COPL-1", "boardId": "b", "title": "x", "updatedAt": "2026-12-15T00:00:00Z", "completedAt": null
        }))
        .unwrap();
        assert!(read.work.is_none());
        let route = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/worker/work.ts")).unwrap();
        assert!(route.contains("export interface Work {\n  role: WorkRole;\n  integrate: Integrate;\n  /** Markdown, addressed to the run: how to do and finish this work. */\n  rules: string;"));
    }

    #[test]
    fn the_wired_feed_says_where_each_agent_runs() {
        let a: WiredAgent = serde_json::from_str(
            r#"{"id":"a","handle":"sam/dev","name":"dev","paused":false,
                "hosts":[{"hostname":"server","live":true},{"hostname":"laptop","live":false}],"liveOnTwoHosts":true}"#,
        )
        .unwrap();
        /* An older Copland's liveOnTwoHosts (gone since COPL-276) is ignored. */
        assert_eq!(a.live_hosts(), ["server"]);
        let old: WiredAgent = serde_json::from_str(r#"{"id":"a","handle":"sam/dev","name":"dev"}"#).unwrap();
        assert!(old.hosts.is_empty());
        let t: WiredTask = serde_json::from_str(
            r#"{"id":"t","boardId":"b","key":"COPL-1","title":"x","agentId":"a","since":null,"live":true,"host":"laptop"}"#,
        )
        .unwrap();
        assert_eq!(t.host.as_deref(), Some("laptop"));
        assert_eq!((t.stage, t.rank), (0, 0.0));
    }

    #[test]
    fn a_read_of_some_wired_tasks_says_which_it_was_asked() {
        let p: WiredPart = serde_json::from_str(
            r#"{"tasks":["t","u"],"todo":[],"blocked":[],"done":[],"doneLimit":20,"doing":[
                {"id":"t","boardId":"b","key":"COPL-1","title":"x","agentId":"a","since":null,"live":false,
                 "host":null,"stage":2,"rank":1.5}]}"#,
        )
        .unwrap();
        assert_eq!(p.tasks, ["t", "u"]);
        assert_eq!((p.doing[0].stage, p.doing[0].rank, p.done_limit), (2, 1.5, 20));
    }

    #[test]
    fn a_run_says_its_host_when_the_server_does() {
        let run: Run =
            serde_json::from_str(r#"{"id":"r","short":"r","status":"running","claims":[],"host":"laptop"}"#).unwrap();
        assert_eq!(run.host.as_deref(), Some("laptop"));
        let old: Run = serde_json::from_str(r#"{"id":"r","short":"r","status":"running","claims":[]}"#).unwrap();
        assert_eq!(old.host, None);
    }

    #[test]
    fn a_finish_says_how_the_runtime_ended() {
        assert_eq!(
            finish_body(Ending::Failed, Some("exit 1 after 3.8s"), None),
            json!({ "status": "failed", "interrupted": false, "reason": "exit 1 after 3.8s" })
        );
        assert_eq!(
            finish_body(
                Ending::Interrupted,
                Some("did not start: bwrap: No such file or directory (os error 2)"),
                None
            ),
            json!({ "status": "cancelled", "interrupted": true, "reason": "did not start: bwrap: No such file or directory (os error 2)" })
        );
        assert_eq!(
            finish_body(Ending::Cancelled, None, None),
            json!({ "status": "cancelled", "interrupted": false })
        );
        /* What the run cost, when its runtime said (COPL-71), as Copland's runUsage takes it. */
        let usage = Usage {
            input_tokens: 1,
            output_tokens: 2,
            cache_read_tokens: 3,
            cache_write_tokens: 4,
            cost_usd: Some(0.5),
            turns: None,
            duration_ms: Some(60_000),
            from_handoff: false,
        };
        assert_eq!(
            finish_body(Ending::Completed, Some("exit 0 after 1m 0s"), Some(&usage)),
            json!({ "status": "completed", "interrupted": false, "reason": "exit 0 after 1m 0s",
                    "usage": { "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 3, "cacheWriteTokens": 4,
                               "costUsd": 0.5, "durationMs": 60_000 } })
        );
        /* COPL-241: started from a handoff, it says so; otherwise the field stays out, for older servers. */
        let handed = Usage {
            from_handoff: true,
            ..usage
        };
        let body = finish_body(Ending::Completed, None, Some(&handed));
        assert_eq!(body["usage"]["fromHandoff"], json!(true));
        /* A run that handed off says so; a server from before handoffs says nothing, read as false. */
        let run: Run = serde_json::from_value(json!({ "id": "r", "short": "0001", "status": "completed", "claims": [], "handedOff": true })).unwrap();
        assert!(run.handed_off);
        let old: Run = serde_json::from_value(json!({ "id": "r", "short": "0001", "status": "completed", "claims": [] })).unwrap();
        assert!(!old.handed_off);
    }

    #[test]
    fn a_task_says_whether_it_has_children() {
        /* A parent's progress counts its children, closed long ago too; a leaf has none. */
        let task = |extra: serde_json::Value| -> Task {
            let mut t = json!({ "id": "t", "key": "COPL-1", "boardId": "b", "title": "", "updatedAt": "", "completedAt": null });
            t.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::from_value(t).unwrap()
        };
        assert!(task(json!({ "progress": { "children": 4, "done": 4, "total": 4 } })).has_children());
        assert!(!task(json!({ "progress": { "children": 0, "done": 0, "total": 0 } })).has_children());
        assert!(!task(json!({})).has_children());
    }

    #[test]
    fn reads_a_shell_and_what_waits_on_a_task() {
        let b: BoardShell = serde_json::from_str(
            r#"{"board":{"id":"b"},"members":[],"labels":[],"version":3,
                "repos":[{"repo":"o/r","kind":"github"}],"stages":[{"id":"s","name":"todo","position":0,"category":"todo"}]}"#,
        )
        .unwrap();
        assert_eq!(b.repos[0].repo, "o/r");
        assert_eq!(b.category("s"), Some("todo"));
        assert_eq!(b.category("x"), None);
        let d: Dependents = serde_json::from_str(
            r#"{"tasks":[{"id":"n","key":"COPL-5","stageId":"s","category":"todo","assigneeIds":["me"]}]}"#,
        )
        .unwrap();
        assert_eq!(d.tasks[0].key, "COPL-5");
        assert_eq!(
            (d.tasks[0].category.as_str(), d.tasks[0].assignee_ids.as_slice()),
            ("todo", &["me".to_string()][..])
        );
    }

    #[test]
    fn reads_the_device_flow_answers() {
        let s: DeviceStart = serde_json::from_str(
            r#"{"deviceCode":"d1","userCode":"WXYZ-1234","verifyUrl":"http://x/device","interval":5,"expiresIn":600}"#,
        )
        .unwrap();
        assert_eq!((s.user_code.as_str(), s.interval, s.expires_in), ("WXYZ-1234", 5, 600));
        let p: DevicePoll = serde_json::from_str(r#"{"status":"pending"}"#).unwrap();
        assert!(matches!(p, DevicePoll::Pending { slow_down: false }));
        let p: DevicePoll = serde_json::from_str(r#"{"status":"pending","slow_down":true}"#).unwrap();
        assert!(matches!(p, DevicePoll::Pending { slow_down: true }));
        let p: DevicePoll = serde_json::from_str(r#"{"status":"expired"}"#).unwrap();
        assert!(matches!(p, DevicePoll::Expired));
        let p: DevicePoll = serde_json::from_str(
            r#"{"status":"approved","url":"http://x","owner":{"handle":"me","token":"cpl_o"},"agents":[{"handle":"me/dev","token":"cpl_a"}]}"#,
        )
        .unwrap();
        let DevicePoll::Approved { url, owner, agents } = p else {
            panic!("not approved")
        };
        assert_eq!((url.as_str(), owner.unwrap().handle.as_str()), ("http://x", "me"));
        assert!(agents[0].scope.is_none());
        assert_eq!(agents[0].token.expose(), "cpl_a");
        assert!(!format!("{:?}", agents[0]).contains("cpl_a"));
        assert!(serde_json::from_str::<DevicePoll>(r#"{"status":"maybe"}"#).is_err());
        /* A write token says so (COPL-109). */
        let p: DevicePoll = serde_json::from_str(
            r#"{"status":"approved","url":"http://x","owner":{"handle":"me","token":"cpl_w","scope":"write"},"agents":[]}"#,
        )
        .unwrap();
        let DevicePoll::Approved { owner, .. } = p else {
            panic!("not approved")
        };
        assert_eq!(owner.unwrap().scope.as_deref(), Some("write"));
    }

    #[test]
    fn reads_a_message_item_and_an_older_one_without() {
        let i: InboxItem = serde_json::from_str(
            r#"{"id":"i1","kind":"message","task":null,"actor":{"id":"u1","handle":"me","avatar":null},"via":null,"comment":null,"message":{"id":"m1","text":"hi","trusted":true},"createdAt":"2026-10-03T00:00:00Z","readAt":null}"#,
        )
        .unwrap();
        assert!(i.task.is_none());
        assert_eq!(
            i.message,
            Some(InboxMessage {
                id: "m1".into(),
                text: "hi".into(),
                trusted: true,
                claim: None
            })
        );
        let claimed: InboxItem = serde_json::from_str(
            r#"{"id":"i3","kind":"message","task":null,"actor":{"id":"u1","handle":"me","avatar":null},"via":null,"comment":null,"message":{"id":"m2","text":"hi","trusted":true,"claim":{"userId":"a","runId":"r-1","run":"r1","kind":"supervised","client":null,"until":"2026-10-04T00:10:00Z"}},"createdAt":"2026-10-04T00:00:00Z","readAt":null}"#,
        )
        .unwrap();
        assert_eq!(claimed.message.unwrap().claim.map(|c| c.run_id), Some("r-1".into()));
        let m: MessageClaimed = serde_json::from_str(
            r#"{"messageId":"m2","claim":{"userId":"a","runId":"r-1","run":"r1","kind":"supervised","client":null,"until":"x"}}"#,
        )
        .unwrap();
        assert_eq!((m.message_id.as_str(), m.claim.run.as_str()), ("m2", "r1"));
        let old: InboxItem = serde_json::from_str(
            r#"{"id":"i2","kind":"commented","task":{"id":"t","key":"T-1","title":"x"},"actor":{"handle":"sam"},"via":null,"createdAt":"2026-10-03T00:00:00Z","readAt":null}"#,
        )
        .unwrap();
        assert!(old.message.is_none());
    }
}
