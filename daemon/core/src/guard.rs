//! What wakes an agent, and what must not wake it twice.
//!
//! The agent marks its inbox read itself, over the MCP. The daemon does only
//! for a closed task with nothing to answer (below), so it has to keep from
//! relaunching on items a run has already seen and left unread. The rules:
//!
//! - Items the agent wrote itself never wake it. "Itself" is the actor's id
//!   against the token's own (the handle only when a server sends no id).
//!   An "unblocked" item (COPL-164) is the exception: the agent closing what
//!   its next task waited on still frees that task for it.
//! - Every message (COPL-106) goes to a message run, about a task or not
//!   (COPL-127): it never joins a task's wake, so no task run handles it.
//!   One run, in the shared workdir, takes the unread messages no live claim
//!   holds and no run of this daemon has had, oldest first
//!   (`MESSAGES_PER_RUN` at most; the rest go to the next), and claims each
//!   in Copland before it starts (COPL-124). Only those it claimed are in
//!   its prompt, so two runs, two daemons or a chat session never handle one
//!   message twice; one another run holds is left to that run.
//! - A message claim ends with its run, so a message a run finished with but
//!   left unread is free again at once. The guard remembers each message a
//!   run claimed, by its item id, so it never launches another here; a new
//!   message does. Any other task-less item is logged and left alone (none
//!   exist).
//! - After a run on a task (or a claim refused), the daemon remembers which
//!   unread items it had and the task's `updatedAt` as the run left it. While
//!   the task's unread items are all ones it remembers and the task has not
//!   changed, it does not launch again. A new item, or a change to the task
//!   by anyone, wakes it. That is why a task the claim refused as "waiting"
//!   needs its "unblocked" item: the tasks it waited on closing changes
//!   nothing on the task itself.
//! - A claim refused because another run holds the task, or holds the story
//!   it is part of as a lane (`lane`, COPL-236), is remembered as held: that
//!   task wakes again once neither it nor its story has a live claim (the
//!   run ended or went quiet), and not while one does, whatever else changes.
//! - A claim refused because the task is closed, when nobody mentioned the
//!   agent there (an assignment, a comment, an unblocked item), is dismissed:
//!   the daemon marks those items read itself (COPL-165), since no run will
//!   ever answer them and its memory would not outlive a restart. A mention
//!   on a closed task still gets a run that answers without a claim, and
//!   that run marks it read.
//! - Before any of that, an item whose task the inbox already says is closed
//!   (COPL-222) is stale unless it is a mention made after the task closed:
//!   anything else there was answered by the work that closed it, or asks
//!   nothing. Stale items never become a wake. The poll marks them read in
//!   one call and says how many once, so a backlog of them after a night
//!   with no daemon costs no claim attempt each and no run. A mention made
//!   after the task closed asks about finished work, and goes on as above.
//! - Once a task has no unread items, its memory is dropped; so is that of a
//!   message once it is read.
//! - Ready work is Copland's word (COPL-294): a wake from `GET /api/tasks/ready`
//!   carries the task's `updatedAt` from there, so a seen one is compared with
//!   no read of its own. A run that failed or was interrupted had its task put
//!   back by Copland, which the guard reads only after the finish, so the task
//!   looks unchanged; while Copland offers it as ready, it is retried once
//!   `retry_after` has passed, doubling with each failure in a row. Copland's
//!   strikes still end it (blocked is never ready). A run that ended well is
//!   not started again on the same offer.
//! - Nothing reaches a run once it has started: what arrives while one is
//!   going waits for the next.
//!
//! Memory is in-process: a restarted daemon launches once more for whatever
//! is still unread (and, for a message, unclaimed).

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use crate::api::{InboxItem, ReadyTask, TaskRef};
use crate::runner::Brief;

/// Who the agent is, as the server says: what its own items are told apart by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub id: String,
    pub handle: String,
}

impl Identity {
    /// Whether the agent itself did this. By id; by handle only when the item has no id.
    pub fn is(&self, item: &InboxItem) -> bool {
        match &item.actor.id {
            Some(id) => *id == self.id,
            None => item.actor.handle.eq_ignore_ascii_case(&self.handle),
        }
    }
}

/// The most messages one run is given; the rest wait for the next.
pub const MESSAGES_PER_RUN: usize = 20;

/// A message sent to the agent (COPL-106), as a run's prompt quotes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    /// The inbox item, for mark_read.
    pub item: String,
    /// The message, for send_message's reply_to.
    pub id: String,
    /// The sender's handle.
    pub from: String,
    /// From the agent's owner (their request), or someone else's (untrusted, like a comment).
    pub trusted: bool,
    pub text: String,
    pub at: String,
    /// The key of the task it is about, when it names one.
    pub task: Option<String>,
    /// A run holds a live claim on it (COPL-124): that run handles it.
    pub claimed: bool,
}

/// A task with unread items for this agent: one possible wake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wake {
    pub task_id: String,
    pub task_key: String,
    /// The unread items, by id.
    pub items: Vec<String>,
    /// The oldest of them, which decides the order tasks are taken in.
    pub oldest: String,
    /// Someone @mentioned the agent in one of them.
    pub mentioned: bool,
    /// One of them is a comment (a mention is one too).
    pub commented: bool,
    /// Copland offers it as a merge continuation whose turn has come (COPL-293): its run carries
    /// on from the handoff, and the guard lets it through once even though the task is unchanged.
    pub resume: bool,
    /// Copland offers it as ready work (`GET /api/tasks/ready`), as it was then (its `updatedAt`):
    /// whether it may start is Copland's word, and the guard reads the task's state from here.
    pub ready: Option<String>,
    /// What was said to it on the task, oldest first, for the prompt to quote (COPL-306).
    pub said: Vec<Said>,
}

/// An inbox item that woke a run on its task (COPL-306): who, what kind (mentioned, commented,
/// assigned, unblocked), and the comment's text for a mention or a comment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub by: String,
    pub kind: String,
    pub text: Option<String>,
    pub at: String,
}

#[derive(Debug, Default, Clone)]
pub struct Plan {
    /// Oldest first.
    pub wakes: Vec<Wake>,
    /// Items the agent wrote itself.
    pub own: Vec<String>,
    /// Unread messages, about a task or not, claimed or not, oldest first.
    pub messages: Vec<Message>,
    /// Other items with no task, which nothing handles.
    pub taskless: Vec<String>,
    /// Items on tasks that have closed since, which ask nothing of the agent (COPL-222): marked
    /// read in one call, with no claim attempt and no run.
    pub stale: Vec<String>,
}

/// The message an item carries, when it is one.
fn message(item: &InboxItem) -> Option<Message> {
    let m = item.message.as_ref().filter(|_| item.kind == "message")?;
    Some(Message {
        item: item.id.clone(),
        id: m.id.clone(),
        from: item.actor.handle.trim_start_matches('@').to_string(),
        trusted: m.trusted,
        text: m.text.clone(),
        at: item.created_at.clone(),
        task: item.task.as_ref().map(|t| t.key.clone()),
        claimed: m.claim.is_some(),
    })
}

fn oldest_first(messages: &mut [Message]) {
    messages.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.item.cmp(&b.item)));
}

/// Group unread items by task, leaving out the agent's own and those without a task.
/// Add the tasks the agent can start now (GET /api/tasks/ready) to the plan, as wakes with no
/// items: nothing was said, the task is simply ready. One already woken by its inbox stays as it
/// is, but takes on the ready one's `resume`. The guard treats them like any other: a task a run
/// already had wakes again only once it changed, except a merge continuation (see `check`).
pub fn add_ready(plan: &mut Plan, ready: &[ReadyTask]) {
    for r in ready {
        if let Some(w) = plan.wakes.iter_mut().find(|w| w.task_id == r.id) {
            w.resume |= r.resume;
            w.ready = Some(r.updated_at.clone());
            continue;
        }
        plan.wakes.push(Wake {
            task_id: r.id.clone(),
            task_key: r.key.clone(),
            items: Vec::new(),
            oldest: r.updated_at.clone(),
            mentioned: false,
            commented: false,
            resume: r.resume,
            ready: Some(r.updated_at.clone()),
            said: Vec::new(),
        });
    }
    plan.wakes
        .sort_by(|a, b| a.oldest.cmp(&b.oldest).then_with(|| a.task_id.cmp(&b.task_id)));
}

pub fn plan(me: &Identity, items: &[InboxItem]) -> Plan {
    let mut plan = Plan::default();
    let mut by_task: HashMap<String, Wake> = HashMap::new();
    for item in items.iter().filter(|i| i.read_at.is_none()) {
        /* Its own doing, except freeing a task of its own: that is news to it too (COPL-164). */
        if me.is(item) && item.kind != "unblocked" {
            plan.own.push(item.id.clone());
            continue;
        }
        /* A message goes to a message run, whatever it is about (COPL-127). */
        if let Some(m) = message(item) {
            plan.messages.push(m);
            continue;
        }
        let Some(task) = &item.task else {
            plan.taskless.push(item.id.clone());
            continue;
        };
        if stale(item, task) {
            plan.stale.push(item.id.clone());
            continue;
        }
        let wake = by_task.entry(task.id.clone()).or_insert_with(|| Wake {
            task_id: task.id.clone(),
            task_key: task.key.clone(),
            items: Vec::new(),
            oldest: item.created_at.clone(),
            mentioned: false,
            commented: false,
            resume: false,
            ready: None,
            said: Vec::new(),
        });
        wake.items.push(item.id.clone());
        wake.said.push(Said {
            by: item.actor.handle.clone(),
            kind: item.kind.clone(),
            text: item.comment.clone(),
            at: item.created_at.clone(),
        });
        if item.created_at < wake.oldest {
            wake.oldest = item.created_at.clone();
        }
        let mentioned = item.kind == "mentioned";
        wake.mentioned |= mentioned;
        wake.commented |= mentioned || item.kind == "commented";
    }
    oldest_first(&mut plan.messages);
    plan.wakes = by_task.into_values().collect();
    for w in &mut plan.wakes {
        w.said.sort_by(|a, b| a.at.cmp(&b.at));
    }
    plan.wakes
        .sort_by(|a, b| a.oldest.cmp(&b.oldest).then_with(|| a.task_id.cmp(&b.task_id)));
    plan
}

/// An item on a task that has closed since, asking nothing of the agent (COPL-222): anything but
/// a mention, or a mention made before the task closed, which the work that closed it answered.
/// A mention made after it closed asks about finished work, and still gets a run.
fn stale(item: &InboxItem, task: &TaskRef) -> bool {
    match &task.completed_at {
        None => false,
        Some(closed) => item.kind != "mentioned" || item.created_at <= *closed,
    }
}

/// What to do when the claim is refused, by the server's reason (its `code`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Another run holds it: come back when that run ends.
    Hold,
    /// Launch anyway, without the claim, to answer what was said to the agent.
    Answer(Brief),
    /// The task is closed and nothing in it asks for an answer: mark its items read (COPL-165).
    Dismiss,
    /// Leave it until something new arrives.
    Skip,
}

/// Someone else's task is answered when it was discussed with the agent (a
/// mention or a comment); a closed one only when the agent was mentioned, so
/// chatter on finished work doesn't launch anything, and is dismissed instead.
/// A bare assignment the agent has since lost is skipped.
pub fn refused(code: Option<&str>, wake: &Wake) -> Refused {
    match code {
        Some("claimed") => Refused::Hold,
        /* A story's task while another run holds the story (COPL-236): that lane does it, and it comes back when that run ends. */
        Some("lane") => Refused::Hold,
        /* Waiting on tasks that aren't done: answer what was said, but those closing is what lets it start. */
        Some("waiting") if wake.mentioned || wake.commented => Refused::Answer(Brief::Waiting),
        Some("assigned_elsewhere") if wake.mentioned => Refused::Answer(Brief::Mentioned),
        Some("assigned_elsewhere") if wake.commented => Refused::Answer(Brief::Commented),
        Some("closed") if wake.mentioned => Refused::Answer(Brief::Closed),
        Some("closed") => Refused::Dismiss,
        _ => Refused::Skip,
    }
}

#[derive(Debug, Clone)]
struct Memory {
    seen: HashSet<String>,
    /// The task as the last run left it; None when it could not be read.
    updated_at: Option<String>,
    /// The last claim was refused because another run held it.
    held: bool,
    /// The last run was a merge continuation's (COPL-293).
    resumed: bool,
    /// Runs in a row on it that failed or were interrupted (COPL-294), and when it may be tried
    /// again: Copland put the work back, so while it offers it as ready, it is retried from then.
    failures: u32,
    retry_at: Option<Instant>,
}

/// How long after a failed run its task is tried again (COPL-294), doubling with each failure in a
/// row up to `RETRY_MAX`. Copland's strikes (three failed runs in a row go to blocked) still decide
/// when a task stops being ready; this only keeps a failing one from starting again at once.
pub const RETRY_FIRST: Duration = if cfg!(test) { Duration::from_millis(100) } else { Duration::from_secs(60) };
pub const RETRY_MAX: Duration = if cfg!(test) { Duration::from_millis(400) } else { Duration::from_secs(30 * 60) };

/// The wait before retrying after `failures` failed runs in a row.
pub fn retry_after(failures: u32) -> Duration {
    RETRY_FIRST.saturating_mul(1 << failures.saturating_sub(1).min(16)).min(RETRY_MAX)
}

#[derive(Debug, Default)]
pub struct WakeGuard {
    tasks: HashMap<String, Memory>,
    /// Messages a run claimed, by item id: one it left unread launches no other.
    messages: HashSet<String>,
}

/// What the guard says about a wake before anything is fetched.
#[derive(Debug, PartialEq, Eq)]
pub enum Check {
    /// Something new: launch.
    New,
    /// Nothing but what a run already had. Launch only if `again` says so, given the task as it is now.
    Seen { updated_at: Option<String>, held: bool },
}

/// The task as it is now, for a wake that was seen: its `updatedAt`, and whether a run holds it. None when it could not be read.
pub type Current<'a> = Option<(&'a str, bool)>;

impl WakeGuard {
    /// A merge continuation (COPL-293) is new unless the last run on it was one too: a lane that
    /// handed off to wait for its turn left the task as it was, and its turn coming changes nothing
    /// on the task, only Copland's word that it may go on. Once a continuation has run, the next
    /// needs a change like any other wake, so a turn that stays due starts no second run here.
    pub fn check(&self, wake: &Wake) -> Check {
        match self.tasks.get(&wake.task_id) {
            Some(m) if wake.resume && !m.resumed => Check::New,
            /* A failed run's task, offered as ready again once its wait is over (COPL-294). */
            Some(m) if wake.ready.is_some() && m.retry_at.is_some_and(|at| Instant::now() >= at) => Check::New,
            Some(m) if wake.items.iter().all(|id| m.seen.contains(id)) => Check::Seen {
                updated_at: m.updated_at.clone(),
                held: m.held,
            },
            _ => Check::New,
        }
    }

    /// Whether a task seen before has changed: it has, unless both sides are equal (two unknowns count as equal, so a task the agent cannot read does not relaunch every poll).
    pub fn changed(remembered: &Option<String>, current: Option<&str>) -> bool {
        remembered.as_deref() != current
    }

    /// Whether a seen task wakes again. One held by another run wakes once it has no live claim, and not before; any other once it changed.
    pub fn again(updated_at: &Option<String>, held: bool, current: Current<'_>) -> bool {
        if held {
            return matches!(current, Some((_, false)));
        }
        Self::changed(updated_at, current.map(|(at, _)| at))
    }

    /// After a run on the task, or a claim refused (`held` when another run had it).
    pub fn remember(&mut self, wake: &Wake, updated_at: Option<String>, held: bool) {
        let memory = self.tasks.entry(wake.task_id.clone()).or_insert_with(|| Memory {
            seen: HashSet::new(),
            updated_at: None,
            held: false,
            resumed: false,
            failures: 0,
            retry_at: None,
        });
        memory.seen.extend(wake.items.iter().cloned());
        memory.updated_at = updated_at;
        memory.held = held;
        memory.resumed = wake.resume;
        memory.retry_at = None;
    }

    /// How a run on the task ended, after `remember` (COPL-294): failed or interrupted, it is retried
    /// once Copland offers it as ready again and its wait is over; ended well, the count starts over.
    pub fn outcome(&mut self, wake: &Wake, failed: bool) {
        let Some(memory) = self.tasks.get_mut(&wake.task_id) else {
            return;
        };
        if failed {
            memory.failures += 1;
            memory.retry_at = Some(Instant::now() + retry_after(memory.failures));
        } else {
            memory.failures = 0;
        }
    }

    /// The messages no run here has had and no run holds, oldest first, at most
    /// `MESSAGES_PER_RUN`: the next message run's batch, for it to claim. Empty when there is
    /// nothing new, whatever is still unread.
    pub fn new_messages(&self, plan: &Plan) -> Vec<Message> {
        plan.messages
            .iter()
            .filter(|m| !m.claimed && !self.messages.contains(&m.item))
            .take(MESSAGES_PER_RUN)
            .cloned()
            .collect()
    }

    /// After a run claimed these messages: they never launch another.
    pub fn remember_messages(&mut self, claimed: &[Message]) {
        self.messages.extend(claimed.iter().map(|m| m.item.clone()));
    }

    /// Whether a run here has had this message.
    pub fn had(&self, item: &str) -> bool {
        self.messages.contains(item)
    }

    /// Forget tasks that have nothing unread any more, and messages that were read.
    pub fn retain(&mut self, plan: &Plan) {
        let live: HashSet<&str> = plan.wakes.iter().map(|w| w.task_id.as_str()).collect();
        self.tasks.retain(|id, _| live.contains(id.as_str()));
        let unread: HashSet<&str> = plan.messages.iter().map(|m| m.item.as_str()).collect();
        self.messages.retain(|id| unread.contains(id.as_str()));
    }

    pub fn remembered(&self) -> usize {
        self.tasks.len() + self.messages.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::Actor;

    fn me() -> Identity {
        Identity {
            id: "u-me".into(),
            handle: "me/dev".into(),
        }
    }

    fn item(id: &str, task: Option<&str>, by: &str, at: &str) -> InboxItem {
        kind_item(id, "commented", task, by, at)
    }

    /// `by` is a handle; its id is "u-<by>", except the agent's own, "u-me".
    fn kind_item(id: &str, kind: &str, task: Option<&str>, by: &str, at: &str) -> InboxItem {
        let actor_id = if by.eq_ignore_ascii_case("me/dev") {
            "u-me".to_string()
        } else {
            format!("u-{by}")
        };
        InboxItem {
            id: id.into(),
            kind: kind.into(),
            task: task.map(|t| TaskRef {
                id: t.into(),
                key: t.to_uppercase(),
                title: String::new(),
                completed_at: None,
            }),
            actor: Actor {
                id: Some(actor_id),
                handle: by.into(),
            },
            via: None,
            message: None,
            comment: None,
            created_at: at.into(),
            read_at: None,
        }
    }

    /// COPL-306: a wake keeps what was said on its task, oldest first, for the prompt to quote.
    #[test]
    fn a_wake_keeps_what_was_said_oldest_first() {
        let later = InboxItem {
            comment: Some("second".into()),
            ..kind_item("i2", "commented", Some("a"), "sam", "2026-01-02T00:00:00.000Z")
        };
        let first = InboxItem {
            comment: Some("@me/dev first".into()),
            ..kind_item("i1", "mentioned", Some("a"), "ann", "2026-01-01T00:00:00.000Z")
        };
        let w = plan(&me(), &[later, first]).wakes[0].clone();
        let said: Vec<(&str, &str, Option<&str>)> =
            w.said.iter().map(|s| (s.by.as_str(), s.kind.as_str(), s.text.as_deref())).collect();
        assert_eq!(said, vec![("ann", "mentioned", Some("@me/dev first")), ("sam", "commented", Some("second"))]);
    }

    fn one(kind: &str) -> Wake {
        plan(
            &me(),
            &[kind_item("i1", kind, Some("a"), "sam", "2026-01-01T00:00:00.000Z")],
        )
        .wakes[0]
            .clone()
    }

    #[test]
    fn groups_by_task_oldest_first_and_drops_own_and_taskless() {
        let items = [
            item("i4", Some("b"), "sam", "2026-01-04T00:00:00.000Z"),
            item("i3", Some("a"), "sam", "2026-01-03T00:00:00.000Z"),
            item("i2", Some("b"), "sam", "2026-01-02T00:00:00.000Z"),
            item("i1", Some("a"), "Me/Dev", "2026-01-01T00:00:00.000Z"),
            item("i0", None, "sam", "2026-01-01T00:00:00.000Z"),
        ];
        let p = plan(&me(), &items);
        assert_eq!(p.own, ["i1"]);
        assert_eq!(p.taskless, ["i0"]);
        let order: Vec<_> = p.wakes.iter().map(|w| (w.task_id.as_str(), w.items.len())).collect();
        assert_eq!(order, [("b", 2), ("a", 1)]);
    }

    /// An item whose task the inbox says closed at `closed`.
    fn on_closed(mut i: InboxItem, closed: &str) -> InboxItem {
        if let Some(t) = i.task.as_mut() {
            t.completed_at = Some(closed.into());
        }
        i
    }

    #[test]
    fn items_on_a_closed_task_are_stale_except_a_mention_made_after_it_closed() {
        let closed = "2026-01-02T00:00:00.000Z";
        let items = [
            on_closed(kind_item("i1", "assigned", Some("a"), "sam", "2026-01-01T00:00:00.000Z"), closed),
            on_closed(kind_item("i2", "commented", Some("a"), "sam", "2026-01-03T00:00:00.000Z"), closed),
            on_closed(kind_item("i3", "unblocked", Some("a"), "sam", "2026-01-03T00:00:00.000Z"), closed),
            /* Asked before it closed: the work that closed it answered. */
            on_closed(kind_item("i4", "mentioned", Some("a"), "sam", "2026-01-01T00:00:00.000Z"), closed),
            /* Asked after: about finished work, still a run. */
            on_closed(kind_item("i5", "mentioned", Some("a"), "sam", "2026-01-03T00:00:00.000Z"), closed),
            /* An open task is untouched. */
            kind_item("i6", "commented", Some("b"), "sam", "2026-01-01T00:00:00.000Z"),
        ];
        let p = plan(&me(), &items);
        assert_eq!(p.stale, ["i1", "i2", "i3", "i4"]);
        let wakes: Vec<_> = p.wakes.iter().map(|w| (w.task_id.as_str(), w.items.clone(), w.mentioned)).collect();
        assert_eq!(
            wakes,
            [("b", vec!["i6".to_string()], false), ("a", vec!["i5".to_string()], true)]
        );
    }

    #[test]
    fn a_closed_task_with_nothing_fresh_makes_no_wake() {
        let p = plan(
            &me(),
            &[on_closed(kind_item("i1", "mentioned", Some("a"), "sam", "2026-01-01T00:00:00.000Z"), "2026-01-01T00:00:00.000Z")],
        );
        assert_eq!(p.stale, ["i1"], "a mention at the very moment it closed counts as before");
        assert!(p.wakes.is_empty());
    }

    #[test]
    fn own_items_alone_do_not_wake() {
        let p = plan(&me(), &[item("i1", Some("a"), "me/dev", "2026-01-01T00:00:00.000Z")]);
        assert!(p.wakes.is_empty());
    }

    #[test]
    fn unblocked_wakes_a_task_its_claim_refused_as_waiting() {
        /* COPL-164: given a task that waits on another, the claim is refused ("waiting") and remembered. */
        let given = kind_item("i1", "assigned", Some("a"), "sam", "2026-01-01T00:00:00.000Z");
        let p = plan(&me(), std::slice::from_ref(&given));
        assert_eq!(refused(Some("waiting"), &p.wakes[0]), Refused::Skip);
        let mut g = WakeGuard::default();
        g.remember(&p.wakes[0], Some("t1".into()), false);
        /* What it waited on closes, which changes nothing on the task: the same items alone stay put. */
        let Check::Seen { updated_at, held } = g.check(&p.wakes[0]) else {
            panic!("seen")
        };
        assert!(!WakeGuard::again(&updated_at, held, Some(("t1", false))));
        /* The unblocked item is new, even when the agent closed what it waited on itself. */
        let freed = kind_item("i2", "unblocked", Some("a"), "me/dev", "2026-01-02T00:00:00.000Z");
        let p = plan(&me(), &[given, freed]);
        assert!(p.own.is_empty());
        assert_eq!(p.wakes[0].items, ["i1", "i2"]);
        assert_eq!(g.check(&p.wakes[0]), Check::New);
    }

    #[test]
    fn own_is_by_id_not_handle() {
        /* Someone else who once had the handle (or a renamed agent): the id decides. */
        let mut theirs = item("i1", Some("a"), "sam", "2026-01-01T00:00:00.000Z");
        theirs.actor.handle = "me/dev".into();
        let mut mine = item("i2", Some("a"), "sam", "2026-01-02T00:00:00.000Z");
        mine.actor.id = Some("u-me".into());
        let p = plan(&me(), &[theirs, mine]);
        assert_eq!(p.own, ["i2"]);
        assert_eq!(p.wakes[0].items, ["i1"]);
    }

    #[test]
    fn own_falls_back_to_the_handle_without_an_id() {
        let mut old = item("i1", Some("a"), "Me/Dev", "2026-01-01T00:00:00.000Z");
        old.actor.id = None;
        let p = plan(&me(), &[old]);
        assert_eq!(p.own, ["i1"]);
    }

    /// COPL-293: a lane parked for its merge turn left its task unchanged, so Copland's offer of it as
    /// a continuation gets through once; after that continuation has run, the same offer needs a change.
    #[test]
    fn a_merge_continuation_wakes_once_on_an_unchanged_task() {
        let mut g = WakeGuard::default();
        let mut p = Plan::default();
        add_ready(&mut p, &[ready("t1", "T-1", "2026-10-03T09:00:00Z")]);
        let parked = p.wakes[0].clone();
        g.remember(&parked, Some("2026-10-03T09:00:00Z".into()), false);
        assert!(matches!(g.check(&parked), Check::Seen { .. }), "parked: nothing new");
        let mut offer = Plan::default();
        add_ready(&mut offer, &[ReadyTask { resume: true, ..ready("t1", "T-1", "2026-10-03T09:00:00Z") }]);
        let resume = offer.wakes[0].clone();
        assert_eq!(g.check(&resume), Check::New, "its turn came: through once");
        g.remember(&resume, Some("2026-10-03T09:00:00Z".into()), false);
        assert!(matches!(g.check(&resume), Check::Seen { .. }), "ran as a continuation: not again unchanged");
        /* An inbox wake on the same task takes on the offer's resume. */
        let mut both = plan(&me(), &[item("i1", Some("t1"), "sam", "2026-01-01T00:00:00.000Z")]);
        add_ready(&mut both, &[ReadyTask { resume: true, ..ready("t1", "T-1", "2026-10-03T09:00:00Z") }]);
        assert!(both.wakes.len() == 1 && both.wakes[0].resume);
    }

    #[test]
    fn same_items_and_same_task_do_not_relaunch() {
        let p = plan(&me(), &[item("i1", Some("a"), "sam", "2026-01-01T00:00:00.000Z")]);
        let mut g = WakeGuard::default();
        assert_eq!(g.check(&p.wakes[0]), Check::New);
        g.remember(&p.wakes[0], Some("t1".into()), false);
        let Check::Seen { updated_at, held } = g.check(&p.wakes[0]) else {
            panic!("should be seen")
        };
        assert!(!held);
        assert!(!WakeGuard::changed(&updated_at, Some("t1")));
        assert!(WakeGuard::changed(&updated_at, Some("t2")));
        assert!(WakeGuard::changed(&updated_at, None));
        assert!(WakeGuard::changed(&None, Some("t1")));
        assert!(!WakeGuard::changed(&None, None));
        assert!(!WakeGuard::again(&updated_at, held, Some(("t1", false))));
        assert!(WakeGuard::again(&updated_at, held, Some(("t2", true))));
    }

    #[test]
    fn a_newer_item_wakes_again() {
        let mut g = WakeGuard::default();
        let first = plan(&me(), &[item("i1", Some("a"), "sam", "2026-01-01T00:00:00.000Z")]);
        g.remember(&first.wakes[0], Some("t1".into()), false);
        let second = plan(
            &me(),
            &[
                item("i2", Some("a"), "sam", "2026-01-02T00:00:00.000Z"),
                item("i1", Some("a"), "sam", "2026-01-01T00:00:00.000Z"),
            ],
        );
        assert_eq!(g.check(&second.wakes[0]), Check::New);
    }

    #[test]
    fn a_held_task_wakes_when_its_claim_is_gone_and_not_before() {
        let mut g = WakeGuard::default();
        let w = one("commented");
        g.remember(&w, Some("t1".into()), true);
        let Check::Seen { updated_at, held } = g.check(&w) else {
            panic!("should be seen")
        };
        assert!(held);
        /* Still claimed: no, even though the holder moved it. */
        assert!(!WakeGuard::again(&updated_at, held, Some(("t1", true))));
        assert!(!WakeGuard::again(&updated_at, held, Some(("t2", true))));
        /* Unreadable: no. */
        assert!(!WakeGuard::again(&updated_at, held, None));
        /* The claim is gone, whether or not the task changed: yes. */
        assert!(WakeGuard::again(&updated_at, held, Some(("t1", false))));
        assert!(WakeGuard::again(&updated_at, held, Some(("t2", false))));
        /* A later attempt that was not held clears it. */
        g.remember(&w, Some("t3".into()), false);
        assert_eq!(
            g.check(&w),
            Check::Seen {
                updated_at: Some("t3".into()),
                held: false
            }
        );
    }

    #[test]
    fn refusals_by_reason() {
        assert_eq!(refused(Some("claimed"), &one("assigned")), Refused::Hold);
        for kind in ["assigned", "unblocked", "commented", "mentioned"] {
            assert_eq!(refused(Some("lane"), &one(kind)), Refused::Hold);
        }
        assert_eq!(
            refused(Some("waiting"), &one("mentioned")),
            Refused::Answer(Brief::Waiting)
        );
        assert_eq!(refused(Some("waiting"), &one("assigned")), Refused::Skip);
        assert_eq!(
            refused(Some("assigned_elsewhere"), &one("mentioned")),
            Refused::Answer(Brief::Mentioned)
        );
        assert_eq!(
            refused(Some("assigned_elsewhere"), &one("commented")),
            Refused::Answer(Brief::Commented)
        );
        assert_eq!(refused(Some("assigned_elsewhere"), &one("assigned")), Refused::Skip);
        assert_eq!(
            refused(Some("closed"), &one("mentioned")),
            Refused::Answer(Brief::Closed)
        );
        assert_eq!(refused(Some("closed"), &one("commented")), Refused::Dismiss);
        assert_eq!(refused(Some("closed"), &one("assigned")), Refused::Dismiss);
        assert_eq!(refused(Some("closed"), &one("unblocked")), Refused::Dismiss);
        assert_eq!(refused(None, &one("mentioned")), Refused::Skip);
        assert_eq!(refused(Some("something_new"), &one("mentioned")), Refused::Skip);
    }

    #[test]
    fn a_mention_marks_the_wake() {
        let p = plan(
            &me(),
            &[
                kind_item("i1", "assigned", Some("a"), "sam", "2026-01-01T00:00:00.000Z"),
                kind_item("i2", "mentioned", Some("a"), "sam", "2026-01-02T00:00:00.000Z"),
            ],
        );
        assert!(p.wakes[0].mentioned && p.wakes[0].commented);
        assert!(!one("assigned").commented);
    }

    #[test]
    fn forgets_tasks_with_nothing_unread() {
        let mut g = WakeGuard::default();
        let p = plan(&me(), &[item("i1", Some("a"), "sam", "2026-01-01T00:00:00.000Z")]);
        g.remember(&p.wakes[0], None, false);
        g.retain(&p);
        assert_eq!(g.remembered(), 1);
        g.retain(&Plan::default());
        assert_eq!(g.remembered(), 0);
    }

    fn ready(id: &str, key: &str, at: &str) -> ReadyTask {
        ReadyTask {
            id: id.into(),
            key: key.into(),
            board_id: "b".into(),
            updated_at: at.into(),
            resume: false,
        }
    }

    /// COPL-294: a failed run's task, offered as ready again with nothing new, is retried once its
    /// wait is over, the wait doubling with each failure in a row; a run that ended well isn't.
    #[test]
    fn a_failed_run_is_retried_after_its_wait_and_a_good_one_is_not() {
        let mut g = WakeGuard::default();
        let mut p = Plan::default();
        add_ready(&mut p, &[ready("t1", "T-1", "2026-10-03T09:00:00Z")]);
        let w = p.wakes[0].clone();
        g.remember(&w, Some("2026-10-03T09:00:00Z".into()), false);
        g.outcome(&w, false);
        assert!(matches!(g.check(&w), Check::Seen { .. }), "ended well: not again unchanged");
        g.remember(&w, Some("2026-10-03T09:00:00Z".into()), false);
        g.outcome(&w, true);
        assert!(matches!(g.check(&w), Check::Seen { .. }), "failed: not at once");
        std::thread::sleep(retry_after(1));
        assert_eq!(g.check(&w), Check::New, "failed: again once its wait is over");
        /* Only while Copland offers it as ready: an inbox wake alone isn't a retry. */
        let inbox = Wake { ready: None, ..w.clone() };
        assert!(matches!(g.check(&inbox), Check::Seen { .. }));
        assert_eq!(retry_after(2), retry_after(1) * 2);
        assert_eq!(retry_after(30), RETRY_MAX);
    }

    #[test]
    fn ready_work_wakes_without_inbox_items_once_until_it_changes() {
        let mut p = Plan::default();
        p.wakes.push(Wake {
            task_id: "t1".into(),
            task_key: "T-1".into(),
            items: vec!["i1".into()],
            oldest: "2026-10-03T10:00:00Z".into(),
            mentioned: false,
            commented: false,
            resume: false,
            ready: None,
            said: Vec::new(),
        });
        add_ready(
            &mut p,
            &[
                ready("t1", "T-1", "2026-10-03T09:00:00Z"),
                ready("t2", "T-2", "2026-10-03T08:00:00Z"),
            ],
        );
        /* The inbox wake stays as it was; the ready one joins, oldest first. */
        assert_eq!(
            p.wakes.iter().map(|w| w.task_key.as_str()).collect::<Vec<_>>(),
            ["T-2", "T-1"]
        );
        assert_eq!(p.wakes[1].items, ["i1"]);
        let pulled = p.wakes[0].clone();
        assert!(pulled.items.is_empty());

        let mut g = WakeGuard::default();
        assert_eq!(g.check(&pulled), Check::New);
        g.remember(&pulled, Some("u1".into()), false);
        let Check::Seen { updated_at, held } = g.check(&pulled) else {
            panic!("a pulled task a run had is seen");
        };
        assert!(!WakeGuard::again(&updated_at, held, Some(("u1", false))));
        assert!(WakeGuard::again(&updated_at, held, Some(("u2", false))));
    }

    fn msg(id: &str, task: Option<&str>, by: &str, at: &str, trusted: bool) -> InboxItem {
        let mut i = kind_item(id, "message", task, by, at);
        i.message = Some(crate::api::InboxMessage {
            id: format!("m-{id}"),
            text: format!("text of {id}"),
            trusted,
            claim: None,
        });
        i
    }

    #[test]
    fn taskless_messages_are_planned_oldest_first_apart_from_tasks() {
        let p = plan(
            &me(),
            &[
                msg("i3", None, "sam", "2026-01-03T00:00:00.000Z", false),
                msg("i2", None, "me/dev", "2026-01-02T00:00:00.000Z", true),
                msg("i1", None, "boss", "2026-01-01T00:00:00.000Z", true),
                /* A message kind without its payload (it can't be quoted): left alone, like any task-less item. */
                kind_item("i0", "message", None, "boss", "2026-01-01T00:00:00.000Z"),
            ],
        );
        assert!(p.wakes.is_empty());
        assert_eq!(p.own, ["i2"]);
        assert_eq!(p.taskless, ["i0"]);
        let got: Vec<_> = p
            .messages
            .iter()
            .map(|m| (m.item.as_str(), m.id.as_str(), m.from.as_str(), m.trusted))
            .collect();
        assert_eq!(got, [("i1", "m-i1", "boss", true), ("i3", "m-i3", "sam", false)]);
        assert_eq!(p.messages[0].text, "text of i1");
    }

    fn claimed(mut i: InboxItem) -> InboxItem {
        if let Some(m) = i.message.as_mut() {
            m.claim = Some(crate::api::Claim {
                run_id: "r-other".into(),
                run: "0b54".into(),
            });
        }
        i
    }

    #[test]
    fn a_message_about_a_task_goes_to_a_message_run_not_the_tasks() {
        let p = plan(
            &me(),
            &[
                msg("i2", Some("a"), "boss", "2026-01-02T00:00:00.000Z", true),
                kind_item("i1", "assigned", Some("a"), "boss", "2026-01-01T00:00:00.000Z"),
            ],
        );
        /* The task wakes for its assignment alone, and nothing there says the agent was spoken to. */
        let w = &p.wakes[0];
        assert_eq!(w.items, ["i1"]);
        assert!(!w.mentioned && !w.commented);
        assert_eq!(refused(Some("closed"), w), Refused::Dismiss);
        /* The message is a message run's, with the task's key to quote. */
        assert_eq!(p.messages.len(), 1);
        assert_eq!(p.messages[0].id, "m-i2");
        assert_eq!(p.messages[0].task.as_deref(), Some("A"));
        assert_eq!(WakeGuard::default().new_messages(&p), p.messages);
        /* A message alone about a task wakes no task run at all. */
        let alone = plan(&me(), &[msg("i3", Some("b"), "boss", "2026-01-03T00:00:00.000Z", true)]);
        assert!(alone.wakes.is_empty());
        assert_eq!(alone.messages.len(), 1);
    }

    #[test]
    fn a_message_another_run_holds_is_left_to_it() {
        let p = plan(
            &me(),
            &[
                claimed(msg("i1", None, "boss", "2026-01-01T00:00:00.000Z", true)),
                msg("i2", Some("a"), "boss", "2026-01-02T00:00:00.000Z", true),
            ],
        );
        assert!(p.messages[0].claimed && !p.messages[1].claimed);
        let g = WakeGuard::default();
        let batch = g.new_messages(&p);
        assert_eq!(batch.iter().map(|m| m.item.as_str()).collect::<Vec<_>>(), ["i2"]);
        /* Everything claimed: no batch, so no run. */
        let all = plan(
            &me(),
            &[claimed(msg("i1", None, "boss", "2026-01-01T00:00:00.000Z", true))],
        );
        assert!(g.new_messages(&all).is_empty());
    }

    #[test]
    fn a_message_a_run_claimed_never_launches_another() {
        let mut g = WakeGuard::default();
        let first = plan(&me(), &[msg("i1", Some("a"), "boss", "2026-01-01T00:00:00.000Z", true)]);
        let batch = g.new_messages(&first);
        assert_eq!(batch.len(), 1);
        assert!(!g.had("i1"));
        g.remember_messages(&batch);
        assert!(g.had("i1"));
        /* Its run ended (so did the claim) and left it unread: nothing new, no run. */
        g.retain(&first);
        assert!(g.new_messages(&first).is_empty());
        /* A new one arrives: a run for it alone. */
        let second = plan(
            &me(),
            &[
                msg("i2", None, "boss", "2026-01-02T00:00:00.000Z", true),
                msg("i1", Some("a"), "boss", "2026-01-01T00:00:00.000Z", true),
            ],
        );
        let batch = g.new_messages(&second);
        assert_eq!(batch.iter().map(|m| m.item.as_str()).collect::<Vec<_>>(), ["i2"]);
        /* Once read, it is forgotten. */
        g.retain(&Plan::default());
        assert_eq!(g.remembered(), 0);
    }

    #[test]
    fn a_message_batch_is_capped_and_the_rest_waits() {
        let items: Vec<_> = (0..MESSAGES_PER_RUN + 3)
            .map(|n| {
                msg(
                    &format!("i{n:02}"),
                    None,
                    "boss",
                    &format!("2026-01-01T00:00:{n:02}.000Z"),
                    true,
                )
            })
            .collect();
        let p = plan(&me(), &items);
        let mut g = WakeGuard::default();
        let first = g.new_messages(&p);
        assert_eq!(first.len(), MESSAGES_PER_RUN);
        assert_eq!(first[0].item, "i00");
        g.remember_messages(&first);
        let rest = g.new_messages(&p);
        assert_eq!(
            rest.iter().map(|m| m.item.as_str()).collect::<Vec<_>>(),
            ["i20", "i21", "i22"]
        );
    }
}
