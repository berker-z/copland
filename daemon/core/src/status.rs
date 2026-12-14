//! What the daemon is doing, as a value for anything outside it (COPL-181): the daemon's
//! `DaemonState` as JSON for the status socket and `copland-daemon status` (COPL-170), as text
//! for a person, and what the box draws (COPL-203), so the JSON carries everything it shows.
//!
//! The JSON is a contract (see the README's "Status"): `version` is 1, fields are only ever
//! added, never renamed or removed, and a client ignores fields it doesn't know. Times are
//! RFC 3339 in UTC, to the second.

use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::live::Link;
use crate::runner::MESSAGES;
use crate::state::{AgentState, DaemonState, Phase};

/// The version of the JSON this daemon writes. Adding a field doesn't change it.
pub const VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    pub version: u32,
    /// Shutdown has begun.
    pub stopping: bool,
    /// This daemon is the service and it starts at login. Every installed one does since COPL-282,
    /// so it is false only for a daemon started some other way (a terminal's). Nothing reads it
    /// any more; it stays because fields are never removed. Added after version 1 shipped, so an
    /// older daemon's status has none.
    #[serde(default)]
    pub autostart: bool,
    /// One per configured agent, in config order.
    pub agents: Vec<Agent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Agent {
    /// Which of the daemon's agents this is, stable across reloads.
    pub slot: u64,
    /// The handle as `daemon.toml` has it.
    pub configured: String,
    /// "owner/name" as the server says, the configured handle until it has.
    pub handle: String,
    /// The agent's user id, once the server has said.
    pub user_id: Option<String>,
    pub url: String,
    /// starting, watching, running or stopped.
    pub state: String,
    /// The live socket: connecting, connected or reconnecting.
    pub live: String,
    pub last_poll: Option<String>,
    /// Unread items in its inbox at the last poll.
    pub unread: u64,
    /// Tasks with unread items for it at the last poll that no run is on, oldest first.
    pub waiting: Vec<String>,
    /// Messages waiting for the next message run.
    pub messages: usize,
    /// A reload changed or removed it, and its loop is winding down.
    pub retiring: bool,
    /// Since when Copland hasn't answered: nothing starts until it does.
    pub unavailable_since: Option<String>,
    /// Held on this machine (the socket's `hold`): nothing starts until it is released. Not
    /// Copland's pause. Added after version 1 shipped, so an older daemon's status has none.
    #[serde(default)]
    pub held: bool,
    /// Until when its runtime's account is out of usage (COPL-195), while it is: nothing starts
    /// until then. Added after version 1 shipped, so an older daemon's status has none.
    #[serde(default)]
    pub out_of_usage_until: Option<String>,
    /// Its runtime account (COPL-232): the runtime and, masked, who is signed in to it
    /// ("claude-code (b…@…)", "codex (3f2a91)"), or the config's `account`. Added after version 1
    /// shipped, so an older daemon's status has none.
    #[serde(default)]
    pub account: Option<String>,
    /// The account whose cap on runs going at once (`max_runs_per_account`) holds back work of
    /// this agent's, while it does: that work is left in todo until a seat is free. Added after
    /// version 1 shipped, so an older daemon's status has none.
    #[serde(default)]
    pub waiting_for_slot: Option<String>,
    /// This box is off for the agent in Copland (COPL-265): its owner runs it on another box, or
    /// none. Nothing starts until they turn this one on; a release here doesn't lift it. Added
    /// after version 1 shipped, so an older daemon's status has none.
    #[serde(default)]
    pub off_in_copland: bool,
    /// Every run going, oldest first.
    pub runs: Vec<Run>,
    /// Each board repo checked from this machine (COPL-178): coding tasks on one it can't push to
    /// are left in todo for a machine that can, and say so in `needs`. Added after version 1
    /// shipped, so an older daemon's status has none.
    #[serde(default)]
    pub repos: Vec<Repo>,
    /// What this machine lacks to start its runs, which wait until it is there.
    pub missing: Option<String>,
    /// What needs the owner to do something about this agent.
    pub needs: Vec<Need>,
    /// The last thing that went wrong, cleared by the next good poll.
    pub last_error: Option<String>,
    pub last_run: Option<LastRun>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Run {
    /// The run's short id.
    pub run: String,
    /// The task's key; None for a run on messages.
    pub task: Option<String>,
    /// task or messages.
    pub kind: String,
    pub since: String,
    /// Where it works, once made; None in the agent's workdir.
    pub worktree: Option<String>,
    /// What it is doing now (COPL-279): its newest step in a line ("edit src/x.ts"), None before
    /// its first or from a runtime that doesn't stream its steps. Absent from an older daemon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// When it took that step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_at: Option<String>,
}

/// One board repo, as this machine reaches it: what the host report sends as a capability.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repo {
    /// "owner/name", or a plain remote without its scheme.
    pub repo: String,
    pub clone: bool,
    pub push: bool,
    /// One line on why not; None when both work.
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LastRun {
    pub run: String,
    pub task: Option<String>,
    pub kind: String,
    /// completed, failed, cancelled, or "skipped (…): …" when it never launched.
    pub outcome: String,
    /// Its runtime died or never started, or the run couldn't get going.
    pub failed: bool,
    /// The claim was refused and nothing launched; `outcome` says why.
    pub skipped: bool,
    /// How its runtime ended ("exit 1 after 3.8s"), once launched.
    pub how: Option<String>,
    /// The plain word for a runtime that died at once with nothing to say.
    pub hint: Option<String>,
    /// The run's log, once its runtime was launched.
    pub log: Option<String>,
    pub ended: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Need {
    /// stopped (the agent isn't watching), missing (its runs can't start), repo (a repo it can't
    /// push to, whose coding tasks it leaves) or failed (its last run).
    pub why: String,
    pub says: String,
}

impl Run {
    /// The task's key, or `runner::MESSAGES` for a run on messages: what `ActiveRun::task` says.
    pub fn key(&self) -> &str {
        self.task.as_deref().unwrap_or(MESSAGES)
    }
}

impl LastRun {
    /// The task's key, or `runner::MESSAGES` for a run on messages: what `RunSummary::task` says.
    pub fn key(&self) -> &str {
        self.task.as_deref().unwrap_or(MESSAGES)
    }
}

impl Status {
    pub fn of(st: &DaemonState) -> Self {
        Self {
            version: VERSION,
            stopping: st.stopping,
            autostart: st.autostart,
            agents: st.agents.iter().map(Agent::of).collect(),
        }
    }

    /// For a person: one block per agent, in the box's words.
    pub fn render(&self) -> String {
        let mut out = String::new();
        if self.stopping {
            out.push_str("stopping\n");
        }
        if self.agents.is_empty() {
            out.push_str("no agents configured\n");
        }
        for (i, a) in self.agents.iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            a.render(&mut out);
        }
        out
    }
}

/// A task's key, or None for the runs on messages.
fn task_of(task: &str) -> (Option<String>, String) {
    if task == MESSAGES {
        (None, "messages".into())
    } else {
        (Some(task.to_string()), "task".into())
    }
}

impl Agent {
    fn of(a: &AgentState) -> Self {
        let state = match a.phase {
            Phase::Starting => "starting",
            Phase::Idle => "watching",
            Phase::Running { .. } => "running",
            Phase::Stopped => "stopped",
        };
        let live = match a.live {
            Link::Connecting => "connecting",
            Link::Connected => "connected",
            Link::Reconnecting => "reconnecting",
        };
        let running: Vec<&str> = a.runs.iter().map(|r| r.task.as_str()).collect();
        let mut needs = Vec::new();
        if a.phase == Phase::Stopped {
            if let Some(e) = &a.last_error {
                needs.push(Need {
                    why: "stopped".into(),
                    says: e.clone(),
                });
            }
        }
        if let Some(m) = &a.missing {
            needs.push(Need {
                why: "missing".into(),
                says: m.clone(),
            });
        }
        for r in a.repos.iter().filter(|r| !(r.clone && r.push)) {
            let why = r.detail.as_deref().unwrap_or("its check failed").trim_end_matches('.');
            needs.push(Need {
                why: "repo".into(),
                says: format!("{}: {why}; its coding tasks are left for a machine that can", r.repo),
            });
        }
        if let Some(r) = a.last_run.as_ref().filter(|r| r.failed) {
            let how = r.how.as_deref().unwrap_or(&r.outcome);
            needs.push(Need {
                why: "failed".into(),
                says: match &r.hint {
                    Some(h) => format!("{} {how}: {h}", r.task),
                    None => format!("{} {how}", r.task),
                },
            });
        }
        Self {
            slot: a.slot,
            configured: a.configured.clone(),
            handle: a.handle.clone(),
            user_id: a.user_id.clone(),
            url: a.url.clone(),
            state: state.into(),
            live: live.into(),
            last_poll: a.last_poll.map(rfc3339),
            unread: a.unread,
            waiting: a
                .waiting
                .iter()
                .filter(|k| !running.contains(&k.as_str()))
                .cloned()
                .collect(),
            messages: a.messages,
            retiring: a.retiring,
            unavailable_since: a.unavailable.map(rfc3339),
            held: a.held,
            out_of_usage_until: a.until(SystemTime::now()).map(rfc3339),
            account: a.account.clone(),
            waiting_for_slot: a.waiting_for_slot.clone(),
            off_in_copland: a.off_in_copland,
            runs: a
                .runs
                .iter()
                .map(|r| {
                    let (task, kind) = task_of(&r.task);
                    Run {
                        run: r.run.clone(),
                        task,
                        kind,
                        since: rfc3339(r.since),
                        worktree: r.worktree.as_ref().map(|p| p.display().to_string()),
                        step: r.step.as_ref().map(|(line, _)| line.clone()),
                        step_at: r.step.as_ref().map(|(_, at)| rfc3339(*at)),
                    }
                })
                .collect(),
            repos: a
                .repos
                .iter()
                .map(|r| Repo {
                    repo: r.repo.clone(),
                    clone: r.clone,
                    push: r.push,
                    detail: r.detail.clone(),
                })
                .collect(),
            missing: a.missing.clone(),
            needs,
            last_error: a.last_error.clone(),
            last_run: a.last_run.as_ref().map(|r| {
                let (task, kind) = task_of(&r.task);
                LastRun {
                    run: r.run.clone(),
                    task,
                    kind,
                    outcome: r.outcome.clone(),
                    failed: r.failed,
                    skipped: r.outcome.starts_with("skipped"),
                    how: r.how.clone(),
                    hint: r.hint.clone(),
                    log: r.log.as_ref().map(|p| p.display().to_string()),
                    ended: rfc3339(r.ended),
                }
            }),
        }
    }

    /// The live socket as the daemon has it; a word this reader doesn't know is still connecting.
    pub fn link(&self) -> Link {
        match self.live.as_str() {
            "connected" => Link::Connected,
            "reconnecting" => Link::Reconnecting,
            _ => Link::Connecting,
        }
    }

    /// What the agent's line says while Copland is down: "Copland unavailable since 23:20 UTC",
    /// as `AgentState::unavailable_line` does.
    pub fn unavailable_line(&self) -> Option<String> {
        self.unavailable_since
            .as_deref()
            .map(|t| format!("Copland unavailable since {}", clock(t)))
    }

    /// "out of usage until 17:10 UTC", as `AgentState::out_of_usage_line` says it, when the status
    /// has it. Whether the reset has passed since is the reader's to see.
    pub fn out_of_usage_line(&self) -> Option<String> {
        self.out_of_usage_until
            .as_deref()
            .map(|t| format!("out of usage until {}", clock(t)))
    }

    /// "waiting for a slot on claude-code (b…@…)" while its account's `max_runs_per_account` holds
    /// its work back (COPL-232). Not a failure or a need: a seat going back starts it by itself.
    pub fn waiting_for_slot_line(&self) -> Option<String> {
        self.waiting_for_slot
            .as_deref()
            .map(|account| format!("waiting for a slot on {account}"))
    }

    fn render(&self, out: &mut String) {
        let doing = match (self.state.as_str(), self.retiring) {
            ("running", true) => "● changes after this run".to_string(),
            ("running", false) => format!(
                "● {}",
                self.runs
                    .iter()
                    .map(|r| r.task.as_deref().unwrap_or("messages"))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            (_, true) => "starting".to_string(),
            ("watching", _) => "○ watching".to_string(),
            (other, _) => other.to_string(),
        };
        out.push_str(&format!("@{}  {doing}\n", self.handle));
        let mut about = vec![self.url.clone(), format!("live {}", self.live)];
        if let Some(account) = &self.account {
            about.push(account.clone());
        }
        if self.handle != self.configured {
            about.insert(0, format!("configured as {}", self.configured));
        }
        out.push_str(&format!("  {}\n", about.join(" · ")));
        if self.off_in_copland {
            out.push_str("  ‖ off in Copland: starts nothing until its owner turns this box on\n");
        }
        if self.held {
            out.push_str("  ‖ held on this machine: starts nothing until released\n");
        }
        if let Some(t) = &self.out_of_usage_until {
            out.push_str(&format!(
                "  ‖ out of usage until {}: starts nothing until then\n",
                clock(t)
            ));
        }
        if let Some(line) = self.waiting_for_slot_line() {
            out.push_str(&format!("  ‖ {line}\n"));
        }
        if let Some(t) = &self.unavailable_since {
            out.push_str(&format!("  × Copland unavailable since {}\n", clock(t)));
        }
        for r in &self.runs {
            let what = r.task.as_deref().unwrap_or("messages");
            let at = r.worktree.as_deref().map(|w| format!(" in {w}")).unwrap_or_default();
            out.push_str(&format!("  ● {what}: run {} since {}{at}\n", r.run, clock(&r.since)));
            if let Some(step) = &r.step {
                let when = r.step_at.as_deref().and_then(|t| t.get(11..19)).unwrap_or("");
                out.push_str(&format!("    → {step} ({when} UTC)\n"));
            }
        }
        let mut inbox = vec![format!("{} unread", self.unread)];
        if !self.waiting.is_empty() {
            inbox.push(format!("todo {}", self.waiting.join(", ")));
        }
        if self.messages > 0 {
            let s = if self.messages == 1 { "" } else { "s" };
            inbox.push(format!("{} message{s} waiting", self.messages));
        }
        out.push_str(&format!("  {}\n", inbox.join(" · ")));
        for n in &self.needs {
            out.push_str(&format!("  × {}\n", n.says));
        }
        if let Some(e) = self
            .last_error
            .as_ref()
            .filter(|e| !self.needs.iter().any(|n| &n.says == *e) && self.unavailable_since.is_none())
        {
            out.push_str(&format!("  × {e}\n"));
        }
        if let Some(r) = &self.last_run {
            let what = r.task.as_deref().unwrap_or("messages");
            let how = r.how.as_deref().map(|h| format!(", {h}")).unwrap_or_default();
            out.push_str(&format!(
                "  last run {} on {what}: {}{how}, ended {}\n",
                r.run,
                r.outcome,
                clock(&r.ended)
            ));
            if let Some(l) = &r.log {
                out.push_str(&format!("    log {l}\n"));
            }
        }
    }
}

/// "2026-10-04T23:20:41Z" → "23:20 UTC", as `state::clock` says it.
fn clock(rfc: &str) -> String {
    match rfc.get(11..16) {
        Some(hm) => format!("{hm} UTC"),
        None => rfc.to_string(),
    }
}

/// RFC 3339 in UTC, to the second: "2026-10-04T23:20:41Z".
pub fn rfc3339(t: SystemTime) -> String {
    let secs = t.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let (days, rest) = (secs / 86_400, secs % 86_400);
    /* Days to a civil date (Howard Hinnant's algorithm). */
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::Duration;

    use super::*;
    use crate::api::RepoCapability;
    use crate::state::RunSummary;

    /// 2026-10-04 23:20:41 UTC.
    fn at(extra: u64) -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_791_156_041 + extra)
    }

    fn busy() -> DaemonState {
        let mut a = AgentState::new("me/dev", "https://copland.example");
        a.slot = 3;
        a.handle = "me/dev".into();
        a.user_id = Some("u-1".into());
        a.phase = Phase::Idle;
        a.live = Link::Connected;
        a.last_poll = Some(at(60));
        a.unread = 4;
        a.waiting = vec!["T-1".into(), "T-2".into()];
        a.messages = 1;
        a.held = true;
        a.off_in_copland = true;
        a.account = Some("claude-code (b…@…)".into());
        a.waiting_for_slot = a.account.clone();
        a.run_started("aaaa", "T-1");
        a.run_started("bbbb", MESSAGES);
        for r in &mut a.runs {
            r.since = at(0);
        }
        a.run_worktree("aaaa", PathBuf::from("/code/repo/T-1"));
        a.missing = Some("bwrap not found on PATH: coding runs can't start".into());
        a.last_error = a.missing.clone();
        a.repos = vec![
            RepoCapability {
                repo: "o/ok".into(),
                clone: true,
                push: true,
                detail: None,
            },
            RepoCapability {
                repo: "o/ro".into(),
                clone: true,
                push: false,
                detail: Some("clones, but can't push: Permission to o/ro.git denied to me.".into()),
            },
        ];
        a.last_run = Some(RunSummary {
            run: "cccc".into(),
            task: "T-9".into(),
            outcome: "failed".into(),
            failed: true,
            how: Some("exit 1 after 3.8s".into()),
            hint: None,
            log: Some(PathBuf::from("/state/runs/cccc.log")),
            ended: at(30),
        });
        DaemonState {
            agents: vec![a],
            stopping: false,
            autostart: false,
        }
    }

    #[test]
    fn times_are_rfc3339_utc() {
        assert_eq!(rfc3339(at(0)), "2026-10-04T23:20:41Z");
        assert_eq!(rfc3339(SystemTime::UNIX_EPOCH), "1970-01-01T00:00:00Z");
        /* A leap day, and the turn of a year. */
        assert_eq!(
            rfc3339(SystemTime::UNIX_EPOCH + Duration::from_secs(951_782_400)),
            "2000-02-29T00:00:00Z"
        );
        assert_eq!(
            rfc3339(SystemTime::UNIX_EPOCH + Duration::from_secs(1_798_761_599)),
            "2026-12-31T23:59:59Z"
        );
    }

    /// The contract: these names and this shape. A field may be added here, never renamed or removed.
    #[test]
    fn the_json_keeps_its_fields() {
        let json = serde_json::to_value(Status::of(&busy())).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "version": 1,
                "stopping": false,
                "autostart": false,
                "agents": [{
                    "slot": 3,
                    "configured": "me/dev",
                    "handle": "me/dev",
                    "user_id": "u-1",
                    "url": "https://copland.example",
                    "state": "running",
                    "live": "connected",
                    "last_poll": "2026-10-04T23:21:41Z",
                    "unread": 4,
                    "waiting": ["T-2"],
                    "messages": 1,
                    "retiring": false,
                    "unavailable_since": null,
                    "held": true,
                    "out_of_usage_until": null,
                    "account": "claude-code (b…@…)",
                    "waiting_for_slot": "claude-code (b…@…)",
                    "off_in_copland": true,
                    "runs": [
                        {
                            "run": "aaaa",
                            "task": "T-1",
                            "kind": "task",
                            "since": "2026-10-04T23:20:41Z",
                            "worktree": "/code/repo/T-1"
                        },
                        {
                            "run": "bbbb",
                            "task": null,
                            "kind": "messages",
                            "since": "2026-10-04T23:20:41Z",
                            "worktree": null
                        }
                    ],
                    "repos": [
                        { "repo": "o/ok", "clone": true, "push": true, "detail": null },
                        {
                            "repo": "o/ro",
                            "clone": true,
                            "push": false,
                            "detail": "clones, but can't push: Permission to o/ro.git denied to me."
                        }
                    ],
                    "missing": "bwrap not found on PATH: coding runs can't start",
                    "needs": [
                        { "why": "missing", "says": "bwrap not found on PATH: coding runs can't start" },
                        {
                            "why": "repo",
                            "says": "o/ro: clones, but can't push: Permission to o/ro.git denied to me; its coding tasks are left for a machine that can"
                        },
                        { "why": "failed", "says": "T-9 exit 1 after 3.8s" }
                    ],
                    "last_error": "bwrap not found on PATH: coding runs can't start",
                    "last_run": {
                        "run": "cccc",
                        "task": "T-9",
                        "kind": "task",
                        "outcome": "failed",
                        "failed": true,
                        "skipped": false,
                        "how": "exit 1 after 3.8s",
                        "hint": null,
                        "log": "/state/runs/cccc.log",
                        "ended": "2026-10-04T23:21:11Z"
                    }
                }]
            })
        );
    }

    #[test]
    fn it_reads_back_what_it_writes() {
        let s = Status::of(&busy());
        let back: Status = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
        /* A newer daemon's added field is ignored by an older reader. */
        let mut v = serde_json::to_value(&s).unwrap();
        v["agents"][0]["paused"] = serde_json::json!(true);
        v["later"] = serde_json::json!("x");
        assert_eq!(serde_json::from_value::<Status>(v.clone()).unwrap(), s);
        /* A daemon from before `held` says nothing of it: not held. */
        v["agents"][0].as_object_mut().unwrap().remove("held");
        v["agents"][0].as_object_mut().unwrap().remove("repos");
        /* Nor one from before accounts (COPL-232): no account, nothing waiting for a slot. */
        v["agents"][0].as_object_mut().unwrap().remove("account");
        v["agents"][0].as_object_mut().unwrap().remove("waiting_for_slot");
        /* Nor one from before the box's switch (COPL-265): not off. */
        v["agents"][0].as_object_mut().unwrap().remove("off_in_copland");
        let old = serde_json::from_value::<Status>(v).unwrap();
        assert!(!old.agents[0].held && !old.agents[0].off_in_copland && old.agents[0].repos.is_empty());
        assert_eq!(
            (
                old.agents[0].account.as_deref(),
                old.agents[0].waiting_for_slot.as_deref()
            ),
            (None, None)
        );
    }

    #[test]
    fn says_what_the_state_says() {
        let mut st = busy();
        st.agents[0].unavailable = Some(at(0));
        let s = Status::of(&st);
        let a = &s.agents[0];
        assert_eq!(a.link(), Link::Connected);
        assert_eq!(a.unavailable_line(), st.agents[0].unavailable_line());
        assert_eq!(
            a.runs.iter().map(Run::key).collect::<Vec<_>>(),
            st.agents[0].runs.iter().map(|r| r.task.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(a.last_run.as_ref().map(LastRun::key), Some("T-9"));
        for (live, link) in [
            ("connecting", Link::Connecting),
            ("reconnecting", Link::Reconnecting),
            ("later", Link::Connecting),
        ] {
            let b = Agent {
                live: live.into(),
                ..a.clone()
            };
            assert_eq!(b.link(), link);
        }
    }

    #[test]
    fn a_refused_claim_is_a_skipped_last_run_and_a_stopped_agent_needs_you() {
        let mut a = AgentState::new("me/dev", "http://x");
        a.phase = Phase::Stopped;
        a.last_error = Some("the token for @me/dev is read-only".into());
        a.last_run = Some(RunSummary {
            run: "dddd".into(),
            task: "T-4".into(),
            outcome: "skipped (cancelled): closed".into(),
            failed: false,
            how: None,
            hint: None,
            log: None,
            ended: at(0),
        });
        let s = Status::of(&DaemonState {
            agents: vec![a],
            stopping: true,
            autostart: false,
        });
        let a = &s.agents[0];
        assert_eq!(a.state, "stopped");
        assert!(a.last_run.as_ref().is_some_and(|r| r.skipped && !r.failed));
        assert_eq!(
            a.needs,
            vec![Need {
                why: "stopped".into(),
                says: "the token for @me/dev is read-only".into()
            }]
        );
        assert_eq!(
            s.render(),
            "stopping\n\
             @me/dev  stopped\n  \
             http://x · live connecting\n  \
             0 unread\n  \
             × the token for @me/dev is read-only\n  \
             last run dddd on T-4: skipped (cancelled): closed, ended 23:20 UTC\n"
        );
    }

    /// COPL-195: until when the runtime is out of usage, while it is, in the JSON and the text.
    #[test]
    fn says_until_when_it_is_out_of_usage() {
        let mut a = AgentState::new("me/dev", "http://x");
        a.phase = Phase::Idle;
        let until = SystemTime::now() + Duration::from_secs(3600);
        a.out_of_usage = Some(until);
        let mut st = DaemonState {
            agents: vec![a],
            stopping: false,
            autostart: false,
        };
        let s = Status::of(&st);
        assert_eq!(s.agents[0].out_of_usage_until, Some(rfc3339(until)));
        assert_eq!(
            s.agents[0].out_of_usage_line(),
            st.agents[0].out_of_usage_line(SystemTime::now())
        );
        assert!(!s.agents[0].held, "not a hold by hand");
        let line = format!(
            "  ‖ out of usage until {}: starts nothing until then\n",
            crate::state::clock(until)
        );
        assert!(s.render().contains(&line), "{}", s.render());
        /* An older daemon's status says nothing of it. */
        let mut v = serde_json::to_value(&s).unwrap();
        v["agents"][0].as_object_mut().unwrap().remove("out_of_usage_until");
        assert_eq!(
            serde_json::from_value::<Status>(v).unwrap().agents[0].out_of_usage_until,
            None
        );
        /* Once the reset has passed, it is no longer said. */
        st.agents[0].out_of_usage = Some(SystemTime::now() - Duration::from_secs(1));
        assert_eq!(Status::of(&st).agents[0].out_of_usage_until, None);
        assert!(!Status::of(&st).render().contains("out of usage"));
    }

    #[test]
    fn the_text_is_one_block_per_agent_in_the_boxs_words() {
        let mut st = busy();
        let mut idle = AgentState::new("me/ops", "http://x");
        idle.handle = "me/ops-renamed".into();
        idle.phase = Phase::Idle;
        idle.unavailable = Some(at(0));
        idle.last_error = idle.unavailable_line();
        st.agents.push(idle);
        assert_eq!(
            Status::of(&st).render(),
            "@me/dev  ● T-1, messages\n  \
             https://copland.example · live connected · claude-code (b…@…)\n  \
             ‖ off in Copland: starts nothing until its owner turns this box on\n  \
             ‖ held on this machine: starts nothing until released\n  \
             ‖ waiting for a slot on claude-code (b…@…)\n  \
             ● T-1: run aaaa since 23:20 UTC in /code/repo/T-1\n  \
             ● messages: run bbbb since 23:20 UTC\n  \
             4 unread · todo T-2 · 1 message waiting\n  \
             × bwrap not found on PATH: coding runs can't start\n  \
             × o/ro: clones, but can't push: Permission to o/ro.git denied to me; its coding tasks are left for a machine that can\n  \
             × T-9 exit 1 after 3.8s\n  \
             last run cccc on T-9: failed, exit 1 after 3.8s, ended 23:21 UTC\n    \
             log /state/runs/cccc.log\n\
             \n\
             @me/ops-renamed  ○ watching\n  \
             configured as me/ops · http://x · live connecting\n  \
             × Copland unavailable since 23:20 UTC\n  \
             0 unread\n"
        );
        assert_eq!(Status::of(&DaemonState::default()).render(), "no agents configured\n");
    }
}
