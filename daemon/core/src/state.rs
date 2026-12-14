//! What the daemon is doing, as a value anyone can watch. The headless binary
//! only logs; a window (COPL-33) subscribes to this and draws it.

use std::path::PathBuf;
use std::time::SystemTime;

use crate::api::RepoCapability;
use crate::live::Link;

#[derive(Debug, Clone, Default)]
pub struct DaemonState {
    /// One per configured agent, in config order.
    pub agents: Vec<AgentState>,
    /// Set once shutdown has begun.
    pub stopping: bool,
    /// This daemon is the service and starts at login (`service::autostarts`, COPL-224).
    pub autostart: bool,
}

#[derive(Debug, Clone)]
pub struct AgentState {
    /// Which of the daemon's agents this is: stable across reloads, unlike its place in the list.
    pub slot: u64,
    /// The handle as `daemon.toml` has it, which is how a reload finds the agent again.
    pub configured: String,
    /// The agent's user id, once the server has said who the token is.
    pub user_id: Option<String>,
    /// "owner/name": the configured handle until the server has said.
    pub handle: String,
    pub url: String,
    /// Running while any run is going (the oldest one); see `runs` for all of them.
    pub phase: Phase,
    /// Every run going now, oldest first (COPL-82: an agent may run several at once).
    pub runs: Vec<ActiveRun>,
    pub last_poll: Option<SystemTime>,
    /// Unread items in the agent's inbox at the last poll.
    pub unread: u64,
    /// The last thing that went wrong, cleared by the next good poll.
    pub last_error: Option<String>,
    pub last_run: Option<RunSummary>,
    /// Tasks with unread items for the agent at the last poll, oldest first: what the box draws as todo.
    /// The task a run is on stays listed until the next poll after it, so a reader leaves that one out.
    pub waiting: Vec<String>,
    /// Messages to the agent (COPL-107), with or without a task, that no run has had and none is on
    /// yet: they wait for the next run, since nothing reaches a run once it has started. A run on
    /// messages that point at no task shows in `runs` under the task `runner::MESSAGES`.
    pub messages: usize,
    /// A reload changed or removed this agent and its loop is winding down: at once when idle,
    /// after the run when one is going. Cleared when its new binding starts.
    pub retiring: bool,
    /// The agent's live socket (COPL-62): connected, it wakes on new work at once and polls only
    /// as a fallback; reconnecting, it polls at `poll_interval` until the socket is back.
    pub live: Link,
    /// Since when Copland has answered the agent's polls with no answer or a 502-504 (COPL-148):
    /// while set, the loop starts no run and claims nothing, and the box says so. Runs going are
    /// left alone. Cleared by the next good poll.
    pub unavailable: Option<SystemTime>,
    /// What this machine lacks to start the agent's runs (`agent::Missing::message`), None when
    /// nothing is missing. Also said in `last_error` after a good poll, which is what the box draws.
    pub missing: Option<String>,
    /// Held on this machine (COPL-186), from the status socket's `hold` until its `release`: the
    /// loop starts no run and claims nothing, as while Copland is unavailable, and leaves runs going
    /// alone. Not Copland's pause, which stops the agent's tokens everywhere and which the daemon
    /// never sets. Kept by a reload, forgotten by a restart.
    pub held: bool,
    /// Each board repo this machine checked for the agent (COPL-178), by name: whether it can be
    /// cloned and pushed from here. Its coding tasks on one it can't push to stay in todo,
    /// unclaimed, for a machine that can. Empty for an agent without a `code_command`.
    pub repos: Vec<RepoCapability>,
    /// Until when its runtime's account is out of usage (COPL-195): the reset its last run's runtime
    /// said, or a back-off when it said none. Until then the agent is held as by `held`; a release
    /// by hand clears it, and the loop does once it has passed.
    pub out_of_usage: Option<SystemTime>,
    /// Its runtime account as shown (`account::Account::shown`, COPL-232), as its loop last read it.
    pub account: Option<String>,
    /// The account (as shown) whose runs going at once are at their cap, while work of the agent's
    /// waits for a seat there: nothing is claimed or started for it until one is free.
    pub waiting_for_slot: Option<String>,
    /// This box is off for the agent in Copland (COPL-265): its owner chose another box, or none,
    /// to run it. Held as by `held` (polling, its socket kept, its host still reported), but a
    /// release by hand doesn't lift it: only its owner turning this box on does.
    pub off_in_copland: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Not yet talked to the server.
    Starting,
    Idle,
    /// A run is starting, claiming, or its runtime is alive.
    Running {
        run: String,
        task: String,
        since: SystemTime,
    },
    Stopped,
}

/// One run going now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveRun {
    pub run: String,
    pub task: String,
    pub since: SystemTime,
    /// Where it works, once its worktree (or a lead's view of the repo) is made; None in `workdir`.
    pub worktree: Option<PathBuf>,
    /// What it is doing now (COPL-279): its newest step in a line ("edit src/x.ts") and when.
    pub step: Option<(String, SystemTime)>,
}

#[derive(Debug, Clone)]
pub struct RunSummary {
    pub run: String,
    pub task: String,
    /// completed, failed, cancelled, or "skipped: …" when the claim was refused.
    pub outcome: String,
    /// It went wrong (COPL-136): its runtime died or never started, or the run couldn't get going.
    /// The box says so on the agent's line until its next run.
    pub failed: bool,
    /// How its runtime ended, as the run log's last line says ("exit 1 after 3.8s"), once launched.
    pub how: Option<String>,
    /// The plain word for a runtime that died at once with nothing to say (`runner::Ended::hint`).
    pub hint: Option<String>,
    /// The run's log, once its runtime was launched.
    pub log: Option<PathBuf>,
    pub ended: SystemTime,
}

impl AgentState {
    /// A run started.
    pub fn run_started(&mut self, run: &str, task: &str) {
        self.runs.push(ActiveRun {
            run: run.to_string(),
            task: task.to_string(),
            since: SystemTime::now(),
            worktree: None,
            step: None,
        });
        self.sync_phase();
    }

    /// A run going took a step (COPL-279).
    pub fn run_step(&mut self, run: &str, line: String, at: SystemTime) {
        if let Some(r) = self.runs.iter_mut().find(|r| r.run == run) {
            r.step = Some((line, at));
        }
    }

    /// A run going has its worktree.
    pub fn run_worktree(&mut self, run: &str, dir: PathBuf) {
        if let Some(r) = self.runs.iter_mut().find(|r| r.run == run) {
            r.worktree = Some(dir);
        }
    }

    /// A run ended, however it did.
    pub fn run_ended(&mut self, run: &str) {
        self.runs.retain(|r| r.run != run);
        self.sync_phase();
    }

    /// `phase` from `runs`: the oldest run while any is going, idle once none is.
    fn sync_phase(&mut self) {
        match self.runs.first() {
            Some(r) => {
                self.phase = Phase::Running {
                    run: r.run.clone(),
                    task: r.task.clone(),
                    since: r.since,
                }
            }
            None if matches!(self.phase, Phase::Running { .. }) => self.phase = Phase::Idle,
            None => {}
        }
    }

    /// What the agent's line says while Copland is down: "Copland unavailable since 23:20 UTC".
    pub fn unavailable_line(&self) -> Option<String> {
        self.unavailable
            .map(|t| format!("Copland unavailable since {}", clock(t)))
    }

    /// Whether the loop starts nothing at `now`: held by hand, off in Copland, or out of usage until later.
    pub fn holds(&self, now: SystemTime) -> bool {
        self.held || self.off_in_copland || self.until(now).is_some()
    }

    /// Until when it is out of usage, while that is after `now`.
    pub fn until(&self, now: SystemTime) -> Option<SystemTime> {
        self.out_of_usage.filter(|t| *t > now)
    }

    /// "out of usage until 17:10 UTC", while it is.
    pub fn out_of_usage_line(&self, now: SystemTime) -> Option<String> {
        self.until(now).map(|t| format!("out of usage until {}", clock(t)))
    }

    pub fn new(handle: &str, url: &str) -> Self {
        Self {
            slot: 0,
            configured: handle.to_string(),
            user_id: None,
            handle: handle.to_string(),
            url: url.to_string(),
            phase: Phase::Starting,
            runs: Vec::new(),
            last_poll: None,
            unread: 0,
            last_error: None,
            last_run: None,
            waiting: Vec::new(),
            messages: 0,
            retiring: false,
            live: Link::Connecting,
            unavailable: None,
            missing: None,
            held: false,
            repos: Vec::new(),
            out_of_usage: None,
            account: None,
            waiting_for_slot: None,
            off_in_copland: false,
        }
    }
}

/// The time of day in UTC, "23:20 UTC": what Copland's own times are in.
pub fn clock(t: SystemTime) -> String {
    let secs = t.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_secs()) % 86_400;
    format!("{:02}:{:02} UTC", secs / 3600, secs / 60 % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_since_when_copland_is_unavailable() {
        let mut a = AgentState::new("me/dev", "http://x");
        assert_eq!(a.unavailable_line(), None);
        /* 2026-10-04 23:20:41 UTC. */
        a.unavailable = Some(SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_791_156_041));
        assert_eq!(
            a.unavailable_line().as_deref(),
            Some("Copland unavailable since 23:20 UTC")
        );
    }

    #[test]
    fn out_of_usage_holds_until_the_reset() {
        let mut a = AgentState::new("me/dev", "http://x");
        /* 2026-10-04 23:20:41 UTC. */
        let now = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_791_156_041);
        assert!(!a.holds(now));
        a.out_of_usage = Some(now + std::time::Duration::from_secs(600));
        assert!(a.holds(now));
        assert_eq!(
            a.out_of_usage_line(now).as_deref(),
            Some("out of usage until 23:30 UTC")
        );
        let later = now + std::time::Duration::from_secs(601);
        assert!(!a.holds(later), "the reset passed");
        assert_eq!(a.out_of_usage_line(later), None);
        a.held = true;
        assert!(a.holds(later));
        a.held = false;
        a.off_in_copland = true;
        assert!(a.holds(later), "off in Copland holds it too");
    }

    #[test]
    fn the_phase_follows_the_oldest_run_going() {
        let mut a = AgentState::new("me/dev", "http://x");
        a.phase = Phase::Idle;
        a.run_started("aaaa", "T-1");
        a.run_started("bbbb", "T-2");
        assert_eq!(a.runs.len(), 2);
        assert!(matches!(&a.phase, Phase::Running { run, task, .. } if run == "aaaa" && task == "T-1"));
        a.run_ended("aaaa");
        assert!(matches!(&a.phase, Phase::Running { run, .. } if run == "bbbb"));
        a.run_ended("bbbb");
        assert_eq!(a.phase, Phase::Idle);
        /* Ending a run never wakes a stopped agent. */
        a.phase = Phase::Stopped;
        a.run_ended("cccc");
        assert_eq!(a.phase, Phase::Stopped);
    }
}
