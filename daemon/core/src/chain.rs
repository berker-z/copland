//! Carrying on from earlier work, by handoff (COPL-229).
//!
//! A lane run writes a note on its story before it ends, a comment whose first
//! line is `HANDOFF_MARKER`, and a fresh session starts from the newest one
//! (`latest_handoff`): a story's lane that depends on a closed story (COPL-244),
//! or the same story's next session after one handed off mid-lane (COPL-245, in
//! `agent.rs`). A story that carries on from another also takes its lane worktree
//! (`workspace::lane_from`), so its build output is still warm; the sweep keeps a
//! closed story's worktree while a story waiting on it could still have it
//! (`waited_on`, from the tasks depending on it rather than its whole board,
//! COPL-212).
//!
//! Sessions are never resumed. Chains of standalone tasks (COPL-189,
//! `resume_chains`) once resumed the last task's Claude Code session in its
//! worktree; COPL-190 took that out, since a story's tasks already share one
//! session in its lane.

use std::path::Path;

use crate::api::{Dependent, Task};

/// The task `task` carries on from: one it depends on (`deps`, those it names, as read), closed,
/// assigned to `me` (the agent) as `task` is. The one closed last, when there are several. They
/// share a board, so a repo.
pub fn before<'a>(task: &Task, deps: &'a [Task], me: &str) -> Option<&'a Task> {
    if !task.assignee_ids.iter().any(|a| a == me) {
        return None;
    }
    deps.iter()
        .filter(|t| task.depends_on.contains(&t.id) && !t.key.is_empty())
        .filter(|t| t.completed_at.is_some() && t.assignee_ids.iter().any(|a| a == me))
        .max_by(|a, b| a.completed_at.cmp(&b.completed_at))
}

/// Whether the worktree of `done`, closed, is kept (COPL-244): it is a story, and a task that
/// depends on it (`dependents`, the open ones, `Api::dependents`) may still carry on in it. That
/// is one not parked in backlog, sharing an assignee with it, and with no worktree of its own yet
/// (one that has started elsewhere doesn't want it).
pub fn waited_on(done: &Task, dependents: &[Dependent], code_dir: &Path) -> bool {
    done.level.as_deref() == Some("story")
        && dependents.iter().any(|t| {
            t.category != "backlog"
                && t.assignee_ids.iter().any(|a| done.assignee_ids.contains(a))
                && crate::workspace::valid_key(&t.key)
                && !code_dir.join("work").join(&t.key).exists()
        })
}

/// The first line of a handoff (COPL-243): a comment a lane run writes on its story before it
/// ends. The same string as `HANDOFF_MARKER` in `src/domain/runs.ts`; a test reads it there.
pub const HANDOFF_MARKER: &str = "## Handoff";

/// What a lane carries on from (COPL-244): the story it continues, and that story's newest
/// handoff, or None when it left none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Handoff {
    pub from: String,
    pub text: Option<String>,
    /// The worktree was made on this box just now from the branch as it was pushed (COPL-266):
    /// the work ran on another box, or its worktree here is gone, so only pushed work carried
    /// over. `from` is then the task itself.
    pub pushed: bool,
}

impl Handoff {
    /// A worktree made from `key`'s pushed branch, its handoff still to be read (`text` None).
    pub fn pushed(key: &str) -> Self {
        Handoff {
            from: key.to_string(),
            text: None,
            pushed: true,
        }
    }
}

/// The newest of a task's comments (`GET /api/tasks/:id/comments`, oldest first) whose first line
/// is the marker: its handoff.
pub fn latest_handoff(comments: &[crate::api::Comment]) -> Option<&crate::api::Comment> {
    comments
        .iter()
        .filter(|c| c.text.lines().next().map(str::trim) == Some(HANDOFF_MARKER))
        .max_by(|a, b| a.created_at.cmp(&b.created_at))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// COPL-243/244: the marker is the Worker's, read from its source, and the newest comment
    /// that starts with it is the handoff; one that only mentions it further down isn't.
    #[test]
    fn a_handoff_is_the_newest_comment_starting_with_the_marker() {
        let runs = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/domain/runs.ts")).unwrap();
        assert!(
            runs.contains(&format!("export const HANDOFF_MARKER = {HANDOFF_MARKER:?};")),
            "HANDOFF_MARKER differs from src/domain/runs.ts"
        );
        let comment = |id: &str, at: &str, text: &str| crate::api::Comment {
            id: id.into(),
            author_handle: "me/dev".into(),
            text: text.into(),
            created_at: at.into(),
        };
        let comments = [
            comment("a", "2026-12-01T00:00:00Z", "## Handoff\nfirst"),
            comment("b", "2026-12-02T00:00:00Z", "## Handoff \nsecond"),
            comment("c", "2026-12-03T00:00:00Z", "a note\n## Handoff\nnot one"),
            comment("d", "2026-12-04T00:00:00Z", "## Handoffs are great"),
        ];
        assert_eq!(latest_handoff(&comments).map(|c| c.id.as_str()), Some("b"));
        assert!(latest_handoff(&comments[2..]).is_none());
        assert!(latest_handoff(&[]).is_none());
    }

    fn task(depends: &[&str], assignees: &[&str]) -> Task {
        closed("t", "COPL-9", None, depends, assignees)
    }

    fn closed(id: &str, key: &str, at: Option<&str>, depends: &[&str], assignees: &[&str]) -> Task {
        serde_json::from_value(serde_json::json!({
            "id": id, "key": key, "boardId": "b", "title": "x", "updatedAt": "",
            "completedAt": at, "dependsOn": depends, "assigneeIds": assignees,
        }))
        .unwrap()
    }

    #[test]
    fn a_task_carries_on_from_the_agents_own_closed_task_closed_last() {
        let deps = [
            closed("a", "COPL-1", Some("2026-10-01T00:00:00Z"), &[], &["me"]),
            closed("b", "COPL-2", Some("2026-10-03T00:00:00Z"), &[], &["me", "sam"]),
            closed("c", "COPL-3", Some("2026-10-05T00:00:00Z"), &[], &["sam"]),
            closed("d", "COPL-4", None, &[], &["me"]),
        ];
        let pick = |names: &[&str], who: &[&str]| before(&task(names, who), &deps, "me").map(|t| t.key.clone());
        assert_eq!(pick(&["a", "b", "c"], &["me"]).as_deref(), Some("COPL-2"));
        assert_eq!(pick(&["a"], &["me"]).as_deref(), Some("COPL-1"));
        /* Someone else's, still open, or not one it waits on: cold. */
        assert_eq!(pick(&["c", "d"], &["me"]), None);
        assert_eq!(pick(&[], &["me"]), None);
        /* Not the agent's own task. */
        assert_eq!(pick(&["a"], &["sam"]), None);
    }

    #[test]
    fn a_closed_story_worktree_is_kept_while_a_story_may_want_it() {
        let code = std::env::temp_dir().join(format!("copland-chain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&code);
        let mut done = closed("a", "COPL-1", Some("2026-10-01T00:00:00Z"), &[], &["me"]);
        done.level = Some("story".into());
        let waiting = |category: &str, who: &str| -> Vec<Dependent> {
            serde_json::from_value(serde_json::json!([
                { "id": "n", "key": "COPL-5", "stageId": "s", "category": category, "assigneeIds": [who] },
            ]))
            .unwrap()
        };
        assert!(waited_on(&done, &waiting("todo", "me"), &code));
        assert!(waited_on(&done, &waiting("active", "me"), &code));
        assert!(!waited_on(&done, &waiting("backlog", "me"), &code));
        assert!(!waited_on(&done, &waiting("todo", "sam"), &code));
        assert!(!waited_on(&done, &[], &code));
        /* A plain task's worktree goes when it closes: nothing carries on in it (COPL-190). */
        let task = closed("a", "COPL-1", Some("2026-10-01T00:00:00Z"), &[], &["me"]);
        assert!(!waited_on(&task, &waiting("todo", "me"), &code));
        /* Started in a worktree of its own: it doesn't want this one. */
        std::fs::create_dir_all(code.join("work/COPL-5")).unwrap();
        assert!(!waited_on(&done, &waiting("todo", "me"), &code));
        let _ = std::fs::remove_dir_all(&code);
    }
}
