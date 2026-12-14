//! What the tray shows for a status (COPL-198): its icon, its tooltip and its menu, as plain
//! values, so each platform's item (the StatusNotifierItem here, the macOS one later) only draws
//! them.

use copland_daemon_core::status::{Agent, Status};

/// The four states the icons come in (`daemon/release/tray/<state>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Icon {
    Idle,
    /// A run is going.
    Working,
    /// An agent needs its owner, or its last run failed.
    Needs,
    /// No daemon answers the socket.
    Stopped,
}

impl Icon {
    pub const ALL: [Icon; 4] = [Icon::Idle, Icon::Working, Icon::Needs, Icon::Stopped];

    /// Its directory under `daemon/release/tray`.
    pub fn dir(self) -> &'static str {
        match self {
            Icon::Idle => "idle",
            Icon::Working => "working",
            Icon::Needs => "needs",
            Icon::Stopped => "stopped",
        }
    }
}

/// What a menu entry does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Start `copland-box` on the same config (COPL-201). With no daemon running it offers to
    /// start one, so it is there either way.
    OpenBox,
    /// Hold the agent in this slot on this machine (the socket's `hold`).
    Hold {
        slot: u64,
    },
    Release {
        slot: u64,
    },
    StopRun {
        slot: u64,
        run: String,
    },
    /// Stop the daemon, the way `copland-daemon stop` does, and then quit the tray (COPL-224): a
    /// workstation's Quit Copland.
    StopCopland,
    /// Start the daemon, as `copland-daemon start` does, when none is running.
    StartCopland,
    /// Quit the tray, and only the tray: the daemon keeps running.
    Quit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// A line of the menu; one without an action is shown disabled, as a note.
    Item {
        label: String,
        action: Option<Action>,
    },
    /// A submenu.
    Menu {
        label: String,
        entries: Vec<Entry>,
    },
    Separator,
}

impl Entry {
    fn note(label: impl Into<String>) -> Self {
        Entry::Item {
            label: label.into(),
            action: None,
        }
    }

    fn does(label: impl Into<String>, action: Action) -> Self {
        Entry::Item {
            label: label.into(),
            action: Some(action),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    pub icon: Icon,
    pub title: String,
    /// One line each.
    pub tooltip: Vec<String>,
    pub menu: Vec<Entry>,
}

/// The tray for `status`, None when no daemon answers, with `error` (the last request the daemon
/// refused, or why it can't be reached) in the tooltip and as the menu's first line.
///
/// How it ends depends on the daemon (COPL-224). One started by hand (a workstation's) goes with
/// the tray (COPL-225): the one way to close it is Quit Copland, which stops the daemon and the
/// tray, asking first in a submenu when runs are going. One that starts at login (a server's,
/// `autostart`) outlives the tray, which only quits. With no daemon running, it offers to start
/// one.
pub fn view(status: Option<&Status>, error: Option<&str>) -> View {
    let mut tooltip = Vec::new();
    let mut menu = Vec::new();
    if let Some(e) = error {
        menu.push(Entry::note(format!("× {e}")));
        menu.push(Entry::Separator);
    }
    menu.push(Entry::does("Open the box", Action::OpenBox));
    menu.push(Entry::Separator);
    let icon = match status {
        None => {
            tooltip.push("not running".to_string());
            menu.push(Entry::note("The daemon isn't running"));
            menu.push(Entry::does("Start Copland", Action::StartCopland));
            Icon::Stopped
        }
        Some(s) => {
            if s.stopping {
                tooltip.push("stopping".to_string());
            }
            if s.agents.is_empty() {
                tooltip.push("no agents configured".to_string());
                menu.push(Entry::note("No agents configured"));
            }
            for (i, a) in s.agents.iter().enumerate() {
                tooltip.push(line(a));
                if i > 0 {
                    menu.push(Entry::Separator);
                }
                entries(a, &mut menu);
            }
            if s.agents.iter().any(|a| !a.needs.is_empty()) {
                Icon::Needs
            } else if s.agents.iter().any(|a| !a.runs.is_empty()) {
                Icon::Working
            } else {
                Icon::Idle
            }
        }
    };
    if let Some(e) = error {
        tooltip.push(format!("× {e}"));
    }
    menu.push(Entry::Separator);
    match status {
        None => menu.push(Entry::does("Quit tray", Action::Quit)),
        Some(s) if s.autostart => menu.push(Entry::does("Quit tray (daemon keeps running)", Action::Quit)),
        Some(s) => menu.push(quit(s)),
    }
    View {
        icon,
        title: "Copland".into(),
        tooltip,
        menu,
    }
}

/// Quit Copland: straight away when no run is going, else a submenu saying what quitting does to
/// the runs, its last entry the one that quits.
fn quit(s: &Status) -> Entry {
    let runs: Vec<(&Agent, &str)> = s
        .agents
        .iter()
        .flat_map(|a| a.runs.iter().map(move |r| (a, on(r.task.as_deref()))))
        .collect();
    let goes = |on: &str| match on {
        "messages" => "will be interrupted",
        _ => "will go back to todo",
    };
    let confirm = match runs.as_slice() {
        [] => return Entry::does("Quit Copland", Action::StopCopland),
        [(_, on)] => format!("Quit Copland: 1 run on {on} {}", goes(on)),
        more => format!("Quit Copland: {} runs will be interrupted", more.len()),
    };
    let mut entries = Vec::new();
    if runs.len() > 1 {
        for (a, on) in &runs {
            entries.push(Entry::note(format!("{}'s run on {on} {}", name(a), goes(on))));
        }
        entries.push(Entry::Separator);
    }
    entries.push(Entry::does(confirm, Action::StopCopland));
    Entry::Menu {
        label: "Quit Copland".into(),
        entries,
    }
}

/// "dev" for "berker-z/dev": the name part of the handle the server says.
fn name(a: &Agent) -> &str {
    a.handle.rsplit_once('/').map_or(a.handle.as_str(), |(_, n)| n)
}

/// What one run is on: its task, or the messages.
fn on(task: Option<&str>) -> &str {
    task.unwrap_or("messages")
}

/// "dev · working on COPL-166 · held".
fn line(a: &Agent) -> String {
    let doing = match (a.runs.as_slice(), a.state.as_str()) {
        /* Its current step (COPL-279), when its runtime streams them. */
        ([first], _) => match &first.step {
            Some(step) => format!("working on {}: {step}", on(first.task.as_deref())),
            None => format!("working on {}", on(first.task.as_deref())),
        },
        ([first, rest @ ..], _) => format!("working on {} and {} more", on(first.task.as_deref()), rest.len()),
        ([], "watching") if a.off_in_copland => "off in Copland".to_string(),
        ([], "watching") => "idle".to_string(),
        ([], state) => state.to_string(),
    };
    let mut parts = vec![name(a).to_string(), doing];
    if a.held {
        parts.push("held".into());
    }
    /* Not needs: the account's usage comes back by itself at the reset (COPL-195), and a seat on
    it when a run ends (COPL-232). Out of usage says more, so it wins. */
    parts.extend(a.out_of_usage_line().or_else(|| a.waiting_for_slot_line()));
    if let Some(n) = a.needs.first() {
        parts.push(format!("needs you: {}", n.says));
    }
    parts.join(" · ")
}

fn entries(a: &Agent, menu: &mut Vec<Entry>) {
    let name = name(a);
    menu.push(if a.held {
        Entry::does(
            format!("Release {name} on this machine"),
            Action::Release { slot: a.slot },
        )
    } else {
        Entry::does(format!("Hold {name} on this machine"), Action::Hold { slot: a.slot })
    });
    for r in &a.runs {
        menu.push(Entry::does(
            format!("Stop {name}'s run on {}", on(r.task.as_deref())),
            Action::StopRun {
                slot: a.slot,
                run: r.run.clone(),
            },
        ));
    }
}

#[cfg(test)]
mod tests {
    use copland_daemon_core::status::{Need, Run};

    use super::*;

    fn agent(slot: u64, handle: &str) -> Agent {
        Agent {
            slot,
            configured: handle.into(),
            handle: handle.into(),
            user_id: None,
            url: "http://x".into(),
            state: "watching".into(),
            live: "connected".into(),
            last_poll: None,
            unread: 0,
            waiting: vec![],
            messages: 0,
            retiring: false,
            unavailable_since: None,
            held: false,
            out_of_usage_until: None,
            account: None,
            waiting_for_slot: None,
            off_in_copland: false,
            runs: vec![],
            repos: vec![],
            missing: None,
            needs: vec![],
            last_error: None,
            last_run: None,
        }
    }

    fn run(run: &str, task: Option<&str>) -> Run {
        Run {
            run: run.into(),
            task: task.map(Into::into),
            kind: if task.is_some() { "task" } else { "messages" }.into(),
            since: "2026-10-26T17:00:00Z".into(),
            worktree: None,
            step: None,
            step_at: None,
        }
    }

    #[test]
    fn the_line_says_the_runs_current_step() {
        let mut a = agent(0, "me/dev");
        a.state = "running".into();
        let mut r = run("aaaa", Some("COPL-166"));
        r.step = Some("edit src/x.ts".into());
        a.runs = vec![r];
        assert_eq!(line(&a), "dev · working on COPL-166: edit src/x.ts");
    }

    fn status(agents: Vec<Agent>) -> Status {
        Status {
            version: 1,
            stopping: false,
            autostart: false,
            agents,
        }
    }

    fn open() -> [Entry; 2] {
        [Entry::does("Open the box", Action::OpenBox), Entry::Separator]
    }

    /// How a workstation's menu ends, with no run going: one way out, which stops the daemon too.
    fn quit() -> [Entry; 2] {
        [Entry::Separator, Entry::does("Quit Copland", Action::StopCopland)]
    }

    #[test]
    fn no_daemon_is_not_running() {
        let v = view(None, None);
        assert_eq!(v.icon, Icon::Stopped);
        assert_eq!(v.title, "Copland");
        assert_eq!(v.tooltip, ["not running"]);
        let mut menu = open().to_vec();
        menu.extend([
            Entry::note("The daemon isn't running"),
            Entry::does("Start Copland", Action::StartCopland),
            Entry::Separator,
            Entry::does("Quit tray", Action::Quit),
        ]);
        assert_eq!(v.menu, menu);
    }

    /* COPL-224: a daemon that starts at login outlives the tray, which only quits. */
    #[test]
    fn a_server_daemon_is_left_running_by_quit() {
        let mut a = agent(1, "berker-z/dev");
        a.runs = vec![run("aaaa", Some("COPL-166"))];
        let mut s = status(vec![a]);
        s.autostart = true;
        let v = view(Some(&s), None);
        assert_eq!(
            v.menu[v.menu.len() - 2..],
            [
                Entry::Separator,
                Entry::does("Quit tray (daemon keeps running)", Action::Quit)
            ]
        );
        assert!(!v.menu.iter().any(|e| matches!(e, Entry::Menu { .. })));
    }

    /* COPL-225: a workstation's tray has one way out, Quit Copland, which stops the daemon too,
    and nothing that quits the tray alone. */
    #[test]
    fn a_workstation_tray_only_quits_with_the_daemon() {
        let v = view(Some(&status(vec![agent(1, "berker-z/dev")])), None);
        assert!(v.menu.ends_with(&quit()), "{:?}", v.menu);
        assert!(!v.menu.iter().any(|e| matches!(
            e,
            Entry::Item {
                action: Some(Action::Quit),
                ..
            }
        )));
    }

    /* COPL-224: with a run going, Quit Copland asks first, saying where the run goes. */
    #[test]
    fn quitting_with_a_run_going_asks_first() {
        let mut a = agent(1, "berker-z/dev");
        a.runs = vec![run("aaaa", Some("COPL-166"))];
        let v = view(Some(&status(vec![a])), None);
        assert_eq!(
            v.menu[v.menu.len() - 2..],
            [
                Entry::Separator,
                Entry::Menu {
                    label: "Quit Copland".into(),
                    entries: vec![Entry::does(
                        "Quit Copland: 1 run on COPL-166 will go back to todo",
                        Action::StopCopland
                    )],
                },
            ]
        );
        let mut a = agent(1, "berker-z/dev");
        a.runs = vec![run("bbbb", None)];
        let v = view(Some(&status(vec![a])), None);
        let Some(Entry::Menu { entries, .. }) = v.menu.last() else {
            panic!("a submenu: {:?}", v.menu);
        };
        assert_eq!(
            entries[..],
            [Entry::does(
                "Quit Copland: 1 run on messages will be interrupted",
                Action::StopCopland
            )]
        );
    }

    #[test]
    fn an_agent_watching_is_idle_and_can_be_held() {
        let v = view(Some(&status(vec![agent(1, "berker-z/dev")])), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["dev · idle"]);
        let mut menu = open().to_vec();
        menu.push(Entry::does("Hold dev on this machine", Action::Hold { slot: 1 }));
        menu.extend(quit());
        assert_eq!(v.menu, menu);
    }

    #[test]
    fn held_alone_is_idle_and_can_be_released() {
        let mut a = agent(4, "berker-z/dev");
        a.held = true;
        let v = view(Some(&status(vec![a.clone()])), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["dev · idle · held"]);
        /* COPL-265: off in Copland, not idle; a release here doesn't lift it. */
        a.off_in_copland = true;
        assert_eq!(line(&a), "dev · off in Copland · held");
        assert_eq!(
            v.menu[2],
            Entry::does("Release dev on this machine", Action::Release { slot: 4 })
        );
    }

    #[test]
    fn a_run_going_is_working_on_its_oldest_task_and_each_can_be_stopped() {
        let mut a = agent(2, "berker-z/dev");
        a.state = "running".into();
        a.runs = vec![run("aaaa", Some("COPL-166")), run("bbbb", None)];
        let mut b = agent(3, "berker-z/ops");
        b.state = "running".into();
        b.runs = vec![run("cccc", Some("COPL-12"))];
        let v = view(Some(&status(vec![a, b])), None);
        assert_eq!(v.icon, Icon::Working);
        assert_eq!(
            v.tooltip,
            ["dev · working on COPL-166 and 1 more", "ops · working on COPL-12"]
        );
        let mut menu = open().to_vec();
        menu.extend([
            Entry::does("Hold dev on this machine", Action::Hold { slot: 2 }),
            Entry::does(
                "Stop dev's run on COPL-166",
                Action::StopRun {
                    slot: 2,
                    run: "aaaa".into(),
                },
            ),
            Entry::does(
                "Stop dev's run on messages",
                Action::StopRun {
                    slot: 2,
                    run: "bbbb".into(),
                },
            ),
            Entry::Separator,
            Entry::does("Hold ops on this machine", Action::Hold { slot: 3 }),
            Entry::does(
                "Stop ops's run on COPL-12",
                Action::StopRun {
                    slot: 3,
                    run: "cccc".into(),
                },
            ),
        ]);
        menu.extend([
            Entry::Separator,
            Entry::Menu {
                label: "Quit Copland".into(),
                entries: vec![
                    Entry::note("dev's run on COPL-166 will go back to todo"),
                    Entry::note("dev's run on messages will be interrupted"),
                    Entry::note("ops's run on COPL-12 will go back to todo"),
                    Entry::Separator,
                    Entry::does("Quit Copland: 3 runs will be interrupted", Action::StopCopland),
                ],
            },
        ]);
        assert_eq!(v.menu, menu);
    }

    #[test]
    fn needs_you_wins_over_working() {
        let mut a = agent(1, "berker-z/dev");
        a.state = "running".into();
        a.runs = vec![run("aaaa", Some("COPL-166"))];
        let mut b = agent(2, "berker-z/ops");
        b.needs = vec![Need {
            why: "failed".into(),
            says: "COPL-9 exit 1 after 3.8s".into(),
        }];
        let v = view(Some(&status(vec![a, b])), None);
        assert_eq!(v.icon, Icon::Needs);
        assert_eq!(
            v.tooltip,
            [
                "dev · working on COPL-166",
                "ops · idle · needs you: COPL-9 exit 1 after 3.8s"
            ]
        );
    }

    #[test]
    fn out_of_usage_says_until_when_and_is_not_a_need() {
        let mut a = agent(1, "berker-z/dev");
        a.out_of_usage_until = Some("2026-10-26T17:10:00Z".into());
        let v = view(Some(&status(vec![a])), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["dev · idle · out of usage until 17:10 UTC"]);
    }

    #[test]
    fn waiting_for_a_slot_says_on_which_account_and_is_not_a_need() {
        let mut a = agent(1, "berker-z/dev");
        a.waiting_for_slot = Some("claude-code (b…@…)".into());
        let v = view(Some(&status(vec![a.clone()])), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["dev · idle · waiting for a slot on claude-code (b…@…)"]);
        /* Out of usage on the same account says that instead. */
        a.out_of_usage_until = Some("2026-10-26T17:10:00Z".into());
        let v = view(Some(&status(vec![a])), None);
        assert_eq!(v.tooltip, ["dev · idle · out of usage until 17:10 UTC"]);
    }

    #[test]
    fn a_stopped_agent_and_a_stopping_daemon_say_so() {
        let mut a = agent(1, "dev");
        a.state = "stopped".into();
        let mut s = status(vec![a]);
        s.stopping = true;
        let v = view(Some(&s), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["stopping", "dev · stopped"]);
    }

    #[test]
    fn no_agents_is_idle() {
        let v = view(Some(&status(vec![])), None);
        assert_eq!(v.icon, Icon::Idle);
        assert_eq!(v.tooltip, ["no agents configured"]);
        let mut menu = open().to_vec();
        menu.push(Entry::note("No agents configured"));
        menu.extend(quit());
        assert_eq!(v.menu, menu);
    }

    #[test]
    fn an_error_goes_in_the_tooltip_and_first_in_the_menu() {
        let v = view(
            Some(&status(vec![agent(1, "berker-z/dev")])),
            Some("no run zzzz going for @berker-z/dev (slot 1)"),
        );
        assert_eq!(
            v.tooltip,
            ["dev · idle", "× no run zzzz going for @berker-z/dev (slot 1)"]
        );
        assert_eq!(
            v.menu[..3],
            [
                Entry::note("× no run zzzz going for @berker-z/dev (slot 1)"),
                Entry::Separator,
                Entry::does("Open the box", Action::OpenBox),
            ]
        );
        assert_eq!(view(None, Some("x")).icon, Icon::Stopped);
    }
}
