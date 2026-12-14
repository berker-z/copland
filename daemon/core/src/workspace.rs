//! A coding task's workspace (COPL-79): where its runs do their work.
//!
//! A task on a board with a repo connected gets one workspace, kept across
//! runs: a crashed, resumed or fix-up run continues the same branch. Locally
//! that is a git worktree. One clone per repo, shared by every task and agent
//! on this machine, and one worktree per task beside it:
//!
//! ```text
//! ~/copland/repos/berker-z/copland     the clone
//! ~/copland/work/COPL-79               the task's worktree, on copl-79-<slug>
//! ~/copland/build/berker-z/copland     the repo's build output, shared by its worktrees
//! ```
//!
//! A worker's run gets the repo's build dir as `CARGO_TARGET_DIR` (COPL-187), so its worktrees
//! share one copy of what they compile instead of 6 GB each. Branches with the same dependencies
//! reuse each other's; the price is that cargo builds one at a time there (its build lock) and
//! that switching branches recompiles what differs. It goes with the repo's last worktree.
//!
//! A new worktree starts from the head of the repo's default branch as it is
//! right then, the task's base. A later run finds the worktree and carries on;
//! a worktree that was removed but whose branch still exists (here or on the
//! remote) is made again on that branch. Nothing here knows which runtime will
//! work in it: the daemon hands it the directory and the branch, and the
//! guide on Copland's side says how coding work is finished.
//!
//! A story is a lane (COPL-236): its run does the story's tasks one after
//! another in one worktree, `work/<story key>` (`lane`), and makes each task's
//! branch there itself. It goes when the story closes, like a task's, unless a
//! story waiting on it takes it over (`lane_from`, COPL-244).
//!
//! It is all plain `git` (worktrees need 2.5). Cloning goes over https, so
//! pushing from the worktree uses whatever credential helper the machine has
//! (`gh auth setup-git`, for one).

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use tokio::process::Command;

use crate::chain::Handoff;

/// A realized workspace, for the runtime's environment and the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    /// "owner/name".
    pub repo: String,
    pub key: String,
    /// The worktree.
    pub dir: PathBuf,
    /// The clone it belongs to; its `.git` is where commits land.
    pub clone: PathBuf,
    pub branch: String,
    /// The commit the branch started from, or the merge base with the default branch for one made before.
    pub base: String,
    /// "origin/main".
    pub target: String,
    /// Made by this call, rather than found from an earlier run.
    pub fresh: bool,
    /// Not a worktree to work in but the clone at the default branch, to read: a lead's (COPL-87).
    pub read_only: bool,
    /// Integrated through pull requests (a GitHub repo); false for a plain git remote (COPL-95),
    /// where the work lands by fast-forwarding the default branch.
    pub pull_requests: bool,
    /// The story whose lane worktree this was (COPL-244): a story that depends on it carries on in it.
    pub after: Option<String>,
    /// A story's worktree (COPL-236): its lane run makes each task's branch in it itself.
    pub lane: bool,
    /// What a lane carries on from (COPL-244): the story it depends on and that story's handoff,
    /// which its prompt quotes. None for any other run.
    pub handoff: Option<crate::chain::Handoff>,
    /// How a worktree or local branch kept from an earlier run here stood against the branch as
    /// pushed, when there was something to say (`reconcile`, COPL-295). The prompt says it.
    pub reconciled: Option<Reconciled>,
}

/// What `reconcile` found, and did, when work came back to a worktree or local branch this box
/// kept from before (COPL-295): the task, or the story, may have gone on on another box since.
/// It only ever moves a clean worktree forward, never loses a commit or an uncommitted change,
/// and never pushes: everything else it leaves as it was and reports, for the run to resolve.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reconciled {
    /// It was clean and strictly behind its branch as pushed: fast-forwarded `from` → `to`.
    FastForwarded { branch: String, from: String, to: String },
    /// It was clean, with nothing of its own (on `from`, or detached when None), and a branch named
    /// for the key was pushed from elsewhere: it is on that branch now. `from` stays where it was.
    Switched { from: Option<String>, to: String },
    /// Its branch has commits the pushed one lacks, and nothing pushed that it lacks: kept.
    Ahead { branch: String, ahead: usize },
    /// Strictly behind its branch as pushed, but with uncommitted changes: not moved.
    BehindDirty { branch: String, behind: usize },
    /// Both have commits the other lacks: not moved.
    Diverged { branch: String, ahead: usize, behind: usize, dirty: bool },
    /// On another branch (or detached, when None) with work of its own, or uncommitted changes,
    /// while `pushed` was pushed for the key from elsewhere: not moved.
    OtherBranch { branch: Option<String>, pushed: String, dirty: bool },
}

/// Bring a worktree that an earlier run on this box left (or one just made on a local branch it
/// left) up to date with the remote, as fetched just now, when that is safe (COPL-295). `key` is
/// whose branch it is: the task's, or the story's for a lane, never one for the other. Its own
/// branch is compared with that branch as pushed (`origin/<branch>`); with none pushed under that
/// name, a branch pushed for the key (another title, or a lane left detached) is looked for. None
/// when there is nothing to say: up to date, or nothing pushed.
pub async fn reconcile(clone: &Path, dir: &Path, key: &str, target: &str) -> Result<Option<Reconciled>> {
    let current = current_branch(dir).await;
    let dirty = !git(dir, &["status", "--porcelain", "--untracked-files=normal"]).await?.is_empty();
    let has = |r: String| async move { git(clone, &["rev-parse", "--verify", "--quiet", &r]).await.is_ok() };

    if let Some(branch) = &current
        && has(format!("refs/remotes/origin/{branch}")).await
    {
        let pushed = format!("origin/{branch}");
        let counts = git(dir, &["rev-list", "--left-right", "--count", &format!("HEAD...{pushed}")]).await?;
        let (ahead, behind) = match counts.split_once(char::is_whitespace) {
            Some((a, b)) => (a.trim().parse::<usize>()?, b.trim().parse::<usize>()?),
            None => bail!("git rev-list --count said {counts:?}"),
        };
        let branch = branch.clone();
        return Ok(match (ahead, behind) {
            (0, 0) => None,
            (_, 0) => Some(Reconciled::Ahead { branch, ahead }),
            (0, _) if dirty => Some(Reconciled::BehindDirty { branch, behind }),
            (0, _) => {
                let from = git(dir, &["rev-parse", "HEAD"]).await?;
                match git(dir, &["merge", "--quiet", "--ff-only", &pushed]).await {
                    Ok(_) => Some(Reconciled::FastForwarded {
                        branch,
                        from,
                        to: git(dir, &["rev-parse", "HEAD"]).await?,
                    }),
                    Err(e) => {
                        tracing::warn!(task = %key, "fast-forwarding {branch}: {e:#}");
                        Some(Reconciled::BehindDirty { branch, behind })
                    }
                }
            }
            _ => Some(Reconciled::Diverged { branch, ahead, behind, dirty }),
        });
    }

    /* Its branch was never pushed under this name, or it is detached: is one pushed for the key? */
    let Some(pushed) = pushed_branch(clone, key).await? else {
        return Ok(None);
    };
    if current.as_deref() == Some(pushed.as_str()) {
        return Ok(None);
    }
    let remote = format!("origin/{pushed}");
    /* Its own work: commits on HEAD that neither the pushed branch nor the default branch has. */
    let own: usize = git(dir, &["rev-list", "--count", "HEAD", "--not", &remote, target])
        .await?
        .parse()?;
    let taken = has(format!("refs/heads/{pushed}")).await;
    if dirty || own > 0 || taken {
        return Ok(Some(Reconciled::OtherBranch {
            branch: current,
            pushed,
            dirty,
        }));
    }
    git(dir, &["switch", "--quiet", "--track", "-c", &pushed, &remote]).await?;
    Ok(Some(Reconciled::Switched { from: current, to: pushed }))
}

/// A branch on origin named for the key (as `existing_branch` matches), whatever is local.
async fn pushed_branch(clone: &Path, key: &str) -> Result<Option<String>> {
    let prefix = key.to_lowercase();
    let refs = git(clone, &["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"]).await?;
    Ok(refs
        .lines()
        .find(|n| *n != "HEAD" && (*n == prefix || n.starts_with(&format!("{prefix}-"))))
        .map(str::to_string))
}

/// Where a repo's clone and a task's worktree live under the code directory.
pub fn paths(code_dir: &Path, repo: &str, key: &str) -> Result<(PathBuf, PathBuf)> {
    if !valid_repo(repo) {
        bail!("{repo:?} is not a repo name");
    }
    if !valid_key(key) {
        bail!("{key:?} is not a task key");
    }
    Ok((code_dir.join("repos").join(repo), code_dir.join("work").join(key)))
}

/// Where a repo's worktrees share their build output: `CARGO_TARGET_DIR` for a worker's run.
/// `repo` is checked as `paths` checks it.
pub fn build_dir(code_dir: &Path, repo: &str) -> Result<PathBuf> {
    if !valid_repo(repo) {
        bail!("{repo:?} is not a repo name");
    }
    Ok(code_dir.join("build").join(repo))
}

/// "owner/name" with GitHub's characters, and neither part a dot path.
/// Two or more safe segments: "owner/name" for GitHub, "git/<host>/<path…>" for a plain remote.
fn valid_repo(repo: &str) -> bool {
    let ok = |s: &str| {
        !s.is_empty() && s != "." && s != ".." && s.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
    };
    repo.split('/').count() >= 2 && repo.split('/').all(ok)
}

/// Where a plain git remote's clone goes under `repos/` (COPL-95): "git/" and its name's
/// segments ("codeberg.org/me/proj", or "/srv/git/proj" for a path), each made safe.
pub fn git_dir_name(name: &str) -> String {
    let segments: Vec<String> = name
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| {
            let safe: String = s
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || "-._".contains(c) {
                        c
                    } else {
                        '-'
                    }
                })
                .collect();
            if safe == "." || safe == ".." {
                "-".to_string()
            } else {
                safe
            }
        })
        .collect();
    if segments.is_empty() {
        "git/-".to_string()
    } else {
        format!("git/{}", segments.join("/"))
    }
}

/// "COPL-79": letters and digits, a dash, a number.
pub(crate) fn valid_key(key: &str) -> bool {
    match key.split_once('-') {
        Some((board, n)) => {
            !board.is_empty()
                && board.chars().all(|c| c.is_ascii_alphanumeric())
                && !n.is_empty()
                && n.chars().all(|c| c.is_ascii_digit())
        }
        None => false,
    }
}

/// How long a branch's slug may be: whole words, up to this many characters.
const SLUG_MAX: usize = 40;

/// The branch a task's work goes on: its key, lowercased, then its title as a slug of whole
/// words, so Copland's webhook finds the task by the key and a person can tell branches apart.
pub fn branch_name(key: &str, title: &str) -> String {
    let mut slug = String::new();
    let mut word = String::new();
    for c in title.chars().flat_map(char::to_lowercase).chain([' ']) {
        if c.is_ascii_alphanumeric() {
            word.push(c);
            continue;
        }
        if word.is_empty() {
            continue;
        }
        let joined = if slug.is_empty() {
            word.len()
        } else {
            slug.len() + 1 + word.len()
        };
        if joined > SLUG_MAX {
            /* A first word longer than the whole slug is cut; any later one ends it. */
            if slug.is_empty() {
                slug = word[..SLUG_MAX].to_string();
            }
            break;
        }
        if !slug.is_empty() {
            slug.push('-');
        }
        slug.push_str(&word);
        word.clear();
    }
    let slug = slug.as_str();
    let key = key.to_lowercase();
    if slug.is_empty() { key } else { format!("{key}-{slug}") }
}

/// The repo over https, which the machine's git credential helper can push to.
pub fn github_remote(repo: &str) -> String {
    format!("https://github.com/{repo}.git")
}

/// Make the task's workspace, or find the one an earlier run left. `remote` is where to clone from.
pub async fn realize(code_dir: &Path, remote: &str, repo: &str, key: &str, title: &str) -> Result<Workspace> {
    let (clone, dir) = paths(code_dir, repo, key)?;
    let target = sync(&clone, remote).await?;

    /* A worktree from before, or the task's branch from before (the title may have changed since:
       the key is what matters), brought up to date with what was pushed since where that is safe. */
    let found = if dir.join(".git").exists() {
        Some(false)
    } else {
        /* A stale entry for a worktree whose directory is gone would refuse the add. */
        git(&clone, &["worktree", "prune"]).await?;
        tokio::fs::create_dir_all(dir.parent().expect("a worktree path has a parent")).await?;
        match existing_branch(&clone, key).await? {
            Some(branch) => Some(add_on(&clone, &dir.to_string_lossy(), &branch).await?),
            None => None,
        }
    };
    if let Some(pushed) = found {
        /* One just made from the remote alone is the pushed branch already. */
        let reconciled = match pushed {
            true => None,
            false => reconcile(&clone, &dir, key, &target).await?,
        };
        let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
        let base = git(&dir, &["merge-base", "HEAD", &target]).await?;
        return Ok(Workspace {
            repo: repo.into(),
            key: key.into(),
            dir,
            clone,
            branch,
            base,
            target,
            fresh: false,
            read_only: false,
            pull_requests: true,
            after: None,
            handoff: pushed.then(|| Handoff::pushed(key)),
            lane: false,
            reconciled,
        });
    }
    let path = dir.to_string_lossy().to_string();

    let branch = branch_name(key, title);
    let base = git(&clone, &["rev-parse", &target]).await?;
    git(
        &clone,
        &["worktree", "add", "--quiet", "--no-track", "-b", &branch, &path, &base],
    )
    .await?;
    Ok(Workspace {
        repo: repo.into(),
        key: key.into(),
        dir,
        clone,
        branch,
        base,
        target,
        fresh: true,
        read_only: false,
        pull_requests: true,
        after: None,
        handoff: None,
        lane: false,
        reconciled: None,
    })
}

/// A story's worktree (COPL-236): one for its lane, under the story's key, which its run moves
/// from task to task, making each task's branch itself from the default branch as it is when the
/// task starts. A new one is made detached at the default branch's head as fetched just now, on
/// no branch, since no work goes on the story's own. One an earlier run left is found as it is,
/// on whichever task's branch that run was on.
///
/// A story whose branch exists already (COPL-266: named with its key, as its run makes it since
/// COPL-272) but with no worktree on this box was worked on elsewhere, on a box since turned off,
/// or here before its worktree went: the new worktree goes on that branch, and when the branch is
/// only on the remote, the workspace says so (`Handoff::pushed`) so the prompt says what carried
/// over.
pub async fn lane(code_dir: &Path, remote: &str, repo: &str, key: &str) -> Result<Workspace> {
    let (clone, dir) = paths(code_dir, repo, key)?;
    let target = sync(&clone, remote).await?;
    let fresh = !dir.join(".git").exists();
    let mut pushed = false;
    /* A worktree new on a detached head has nothing to reconcile; one from before, or one on a
       local branch from before, is brought up to date with what was pushed since (COPL-295). */
    let mut kept = !fresh;
    if fresh {
        git(&clone, &["worktree", "prune"]).await?;
        tokio::fs::create_dir_all(dir.parent().expect("a worktree path has a parent")).await?;
        let path = dir.to_string_lossy().to_string();
        match existing_branch(&clone, key).await? {
            Some(branch) => {
                pushed = add_on(&clone, &path, &branch).await?;
                kept = !pushed;
            }
            None => {
                git(&clone, &["worktree", "add", "--quiet", "--detach", &path, &target]).await?;
            }
        }
    }
    let reconciled = match kept {
        true => reconcile(&clone, &dir, key, &target).await?,
        false => None,
    };
    let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    let base = git(&dir, &["merge-base", "HEAD", &target]).await?;
    Ok(Workspace {
        repo: repo.into(),
        key: key.into(),
        dir,
        clone,
        branch,
        base,
        target,
        fresh,
        read_only: false,
        pull_requests: true,
        after: None,
        handoff: pushed.then(|| Handoff::pushed(key)),
        lane: true,
        reconciled,
    })
}

/// A worktree at `path` on `branch`, a branch named for its task that exists already: the local
/// one when there is one, or else a new local branch tracking the remote's. True when it came
/// from the remote alone, which is when only pushed work carried over (COPL-266).
async fn add_on(clone: &Path, path: &str, branch: &str) -> Result<bool> {
    let local = git(clone, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .await
        .is_ok();
    if local {
        git(clone, &["worktree", "add", "--quiet", path, branch]).await?;
    } else {
        git(
            clone,
            &["worktree", "add", "--quiet", "--track", "-b", branch, path, &format!("origin/{branch}")],
        )
        .await?;
    }
    Ok(!local)
}

/// Hand story `from`'s lane worktree on to story `key`, which depends on it (COPL-244): its lane
/// carries on where `from`'s left off. None, with nothing touched, when `key` has a worktree
/// already (a later run of it finds that), or `from` has none of this repo. Otherwise `from`'s
/// worktree loses whatever it left uncommitted (its work is merged; its ignored build output
/// stays), detaches at the default branch as fetched just now, as a lane's starts, and moves to
/// `key`'s place. The local branch it was left on goes, as `remove` would take it. None too when
/// `key` has a branch of its own already, here or on the remote (COPL-295): `lane` goes on that.
pub async fn lane_from(code_dir: &Path, remote: &str, repo: &str, key: &str, from: &str) -> Result<Option<Workspace>> {
    let (clone, dir) = paths(code_dir, repo, key)?;
    let (_, old) = paths(code_dir, repo, from)?;
    if dir.exists() || repo_of(code_dir, from).as_deref() != Some(repo) {
        return Ok(None);
    }
    let target = sync(&clone, remote).await?;
    /* COPL-295: `key` has a branch already, so it was worked on before (elsewhere, or here before
       its worktree went): `lane` carries on on that branch rather than from `from`'s worktree. */
    if existing_branch(&clone, key).await?.is_some() {
        return Ok(None);
    }
    let was = git(&old, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.ok();
    let base = git(&clone, &["rev-parse", &target]).await?;
    /* All in the old place first: should one fail, nothing has moved, and `from`'s sweep takes it. */
    git(&old, &["reset", "--quiet", "--hard"]).await?;
    git(&old, &["clean", "--quiet", "-fd"]).await?;
    git(&old, &["switch", "--quiet", "--detach", &base]).await?;
    if let Some(was) = was {
        let _ = git(&clone, &["branch", "-D", &was]).await;
    }
    git(
        &clone,
        &["worktree", "move", &old.to_string_lossy(), &dir.to_string_lossy()],
    )
    .await?;
    Ok(Some(Workspace {
        repo: repo.into(),
        key: key.into(),
        dir,
        clone,
        branch: "HEAD".into(),
        base,
        target,
        fresh: true,
        read_only: false,
        pull_requests: true,
        after: Some(from.into()),
        lane: true,
        handoff: None,
        reconciled: None,
    }))
}

/// The clone, cloned or fetched, and its default branch ("origin/main").
async fn sync(clone: &Path, remote: &str) -> Result<String> {
    if clone.join(".git").exists() {
        git(clone, &["fetch", "--prune", "--quiet", "origin"]).await?;
    } else {
        let parent = clone.parent().expect("a clone path has a parent");
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("creating {}", parent.display()))?;
        let dest = clone.to_string_lossy().to_string();
        git(parent, &["clone", "--quiet", remote, &dest]).await?;
    }
    default_branch(clone).await
}

/// What a lead reads to plan (COPL-87): the clone itself, checked out at the default branch's
/// head as fetched just now, detached. Nobody works in the clone's own checkout (tasks have
/// worktrees), and the run that reads it can't write there (sandbox/), so leads share it.
pub async fn view(code_dir: &Path, remote: &str, repo: &str, key: &str) -> Result<Workspace> {
    let (clone, _) = paths(code_dir, repo, key)?;
    let target = sync(&clone, remote).await?;
    git(&clone, &["checkout", "--quiet", "--detach", "--force", &target]).await?;
    let base = git(&clone, &["rev-parse", "HEAD"]).await?;
    Ok(Workspace {
        repo: repo.into(),
        key: key.into(),
        dir: clone.clone(),
        clone,
        branch: target.clone(),
        base,
        target,
        fresh: false,
        read_only: true,
        pull_requests: true,
        after: None,
        handoff: None,
        lane: false,
        reconciled: None,
    })
}

/// Remove the task's worktree and its local branch once the task is closed. The remote branch is GitHub's
/// to delete (on merge). Nothing to do when there is none. The repo's shared build output (`build_dir`)
/// holds no task's alone, so it goes only with the repo's last worktree.
pub async fn remove(code_dir: &Path, repo: &str, key: &str) -> Result<bool> {
    let (clone, dir) = paths(code_dir, repo, key)?;
    if !dir.exists() {
        return Ok(false);
    }
    let branch = git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await.ok();
    let path = dir.to_string_lossy().to_string();
    if let Err(e) = git(&clone, &["worktree", "remove", "--force", &path]).await {
        /* Agents share the code directory: another one's sweep got there first. */
        if !dir.exists() {
            return Ok(false);
        }
        return Err(e);
    }
    if let Some(branch) = branch {
        let _ = git(&clone, &["branch", "-D", &branch]).await;
    }
    if !worktrees(code_dir).iter().any(|(_, r)| r == repo) {
        let build = build_dir(code_dir, repo)?;
        if build.exists() {
            tokio::fs::remove_dir_all(&build)
                .await
                .with_context(|| format!("removing {}", build.display()))?;
        }
    }
    Ok(true)
}

/// The worktrees under the code directory, as (key, repo), by key: each directory of `work/` that is
/// named like a task key and is a worktree of one of the clones beside it. Anything else is left alone.
pub fn worktrees(code_dir: &Path) -> Vec<(String, String)> {
    let Ok(entries) = std::fs::read_dir(code_dir.join("work")) else {
        return Vec::new();
    };
    let mut found: Vec<(String, String)> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|key| valid_key(key))
        .filter_map(|key| repo_of(code_dir, &key).map(|repo| (key, repo)))
        .collect();
    found.sort();
    found
}

/// The repo a task's worktree belongs to, from its `.git` file, which names the clone
/// ("gitdir: <code_dir>/repos/<owner>/<name>/.git/worktrees/<key>"). None when it isn't one of ours.
fn repo_of(code_dir: &Path, key: &str) -> Option<String> {
    let text = std::fs::read_to_string(code_dir.join("work").join(key).join(".git")).ok()?;
    let gitdir = PathBuf::from(text.strip_prefix("gitdir:")?.trim());
    let worktrees = gitdir.parent()?;
    let dot_git = worktrees.parent()?;
    if worktrees.file_name()? != "worktrees" || dot_git.file_name()? != ".git" {
        return None;
    }
    let clone = dot_git.parent()?.to_str()?;
    /* Everything after the last "/repos/": "owner/name", or "git/<host>/<path…>" for a plain remote. */
    let repo = clone.rsplit_once("/repos/")?.1.to_string();
    /* By name rather than by prefix, so a code_dir reached through a symlink still matches. */
    let (expected, _) = paths(code_dir, &repo, key).ok()?;
    expected.join(".git").is_dir().then_some(repo)
}

/// How many paths a report keeps, as the Worker does (`TASK_FILES_CAP` in `src/domain/overlap.ts`).
pub const FILES_CAP: usize = 500;
/// The longest path the Worker takes (`TASK_FILE_MAX`); a longer one would refuse the whole report.
const FILE_MAX: usize = 512;

/// What a task's worktree has changed (COPL-103), as `PUT /api/tasks/:id/files` takes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Changes {
    /// The commit the list is against: the merge base with the default branch.
    pub base: String,
    /// Repo-relative paths, sorted, deduplicated, at most `FILES_CAP`.
    pub files: Vec<String>,
    /// More changed than `FILES_CAP`.
    pub truncated: bool,
}

/// The files the task's work has changed: tracked changes against the merge base with the default
/// branch (committed or not), plus untracked files that aren't ignored. Against the merge base and
/// not the commit the work started from, so main merged into the branch doesn't count as the
/// task's. The workspace's base stands in when there is no merge base. In a lane (COPL-272) every
/// task of the story is on the story's one branch, so a task's files are those of the commits that
/// name its key (`ws.key`), merges left out, plus what is uncommitted, which is the work of the
/// task the lane is on: otherwise each task would report the ones before it too, and overlap
/// would show a story's tasks sharing files they don't. Paths the Worker would refuse (control
/// characters, backslashes, longer than it keeps) are left out, rather than have them refuse the
/// lot.
pub async fn changed_files(ws: &Workspace) -> Result<Changes> {
    let base = match git(&ws.dir, &["merge-base", "HEAD", &ws.target]).await {
        Ok(b) if !b.is_empty() => b,
        _ => ws.base.clone(),
    };
    let untracked = git_raw(&ws.dir, &["ls-files", "--others", "--exclude-standard", "-z"]).await?;
    if !ws.lane {
        let tracked = git_raw(&ws.dir, &["diff", "--name-only", "--no-renames", "-z", &base, "--"]).await?;
        return Ok(capped(base, tracked.split('\0').chain(untracked.split('\0'))));
    }
    let mut files = git_raw(&ws.dir, &["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]).await?;
    for (sha, message) in branch_commits(ws, &base).await? {
        if names(&message, &ws.key) {
            files.push('\0');
            files.push_str(&git_raw(&ws.dir, &["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", &sha]).await?);
        }
    }
    Ok(capped(base, files.split('\0').chain(untracked.split('\0'))))
}

/// The commits on HEAD since `base`, newest first, merges left out: (sha, message).
async fn branch_commits(ws: &Workspace, base: &str) -> Result<Vec<(String, String)>> {
    let range = format!("{base}..HEAD");
    let log = git_raw(&ws.dir, &["log", "--no-merges", "--format=%H%x00%B%x1e", &range]).await?;
    Ok(log
        .split('\x1e')
        .filter_map(|c| c.trim_start().split_once('\0'))
        .map(|(sha, message)| (sha.to_string(), message.to_string()))
        .collect())
}

/// The messages of a lane's commits on its story's branch since the default branch, newest first,
/// merges left out (COPL-272): which of its tasks have work committed. Empty when there are none
/// or they can't be read.
pub async fn branch_messages(ws: &Workspace) -> Vec<String> {
    let base = match git(&ws.dir, &["merge-base", "HEAD", &ws.target]).await {
        Ok(b) if !b.is_empty() => b,
        _ => ws.base.clone(),
    };
    branch_commits(ws, &base)
        .await
        .map(|c| c.into_iter().map(|(_, m)| m).collect())
        .unwrap_or_default()
}

/// Whether `text` names the task `key` (COPL-12) as a whole key, in any case: COPL-1 is not in
/// COPL-12, nor in XCOPL-1.
pub fn names(text: &str, key: &str) -> bool {
    let (text, key) = (text.to_ascii_lowercase(), key.to_ascii_lowercase());
    text.match_indices(&key).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + key.len()..].chars().next();
        !before.is_some_and(|c| c.is_ascii_alphanumeric()) && !after.is_some_and(|c| c.is_ascii_digit())
    })
}

/// The branch checked out in a worktree, if any (a lane's between tasks is detached).
pub async fn current_branch(dir: &Path) -> Option<String> {
    git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.ok()
}

/// Sorted, deduplicated and capped the way the Worker keeps a report.
fn capped<'a>(base: String, paths: impl Iterator<Item = &'a str>) -> Changes {
    let mut files: Vec<String> = paths
        .filter(|p| !p.is_empty() && p.len() <= FILE_MAX && !p.contains('\\') && !p.chars().any(char::is_control))
        .map(str::to_string)
        .collect();
    files.sort();
    files.dedup();
    let truncated = files.len() > FILES_CAP;
    files.truncate(FILES_CAP);
    Changes { base, files, truncated }
}

/// "origin/main", from the clone's idea of the remote's HEAD.
async fn default_branch(clone: &Path) -> Result<String> {
    if let Ok(head) = git(clone, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).await {
        return Ok(head);
    }
    git(clone, &["remote", "set-head", "origin", "--auto"]).await?;
    git(clone, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).await
}

/// A branch, local or on origin, named for this task: its lowercased key, alone or followed by a dash.
async fn existing_branch(clone: &Path, key: &str) -> Result<Option<String>> {
    let prefix = key.to_lowercase();
    let refs = git(
        clone,
        &[
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes/origin",
        ],
    )
    .await?;
    let mut remote = None;
    for r in refs.lines() {
        let (name, local) = match (r.strip_prefix("refs/heads/"), r.strip_prefix("refs/remotes/origin/")) {
            (Some(n), _) => (n, true),
            (_, Some(n)) => (n, false),
            _ => continue,
        };
        if name == prefix || name.starts_with(&format!("{prefix}-")) {
            if local {
                return Ok(Some(name.to_string()));
            }
            remote.get_or_insert_with(|| name.to_string());
        }
    }
    Ok(remote)
}

/// Run git in `dir`; its trimmed stdout, or an error with its stderr.
async fn git(dir: &Path, args: &[&str]) -> Result<String> {
    Ok(git_raw(dir, args).await?.trim().to_string())
}

/// Run git in `dir`; its stdout as it is, for `-z` lists, where a path may end in a space.
async fn git_raw(dir: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await
        .with_context(|| format!("running git {}", args.join(" ")))?;
    if !out.status.success() {
        return Err(anyhow!(
            "git {} in {}: {}",
            args.join(" "),
            dir.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_names_start_with_the_key() {
        assert_eq!(
            branch_name("COPL-79", "Daemon: realize a task's workspace"),
            "copl-79-daemon-realize-a-task-s-workspace"
        );
        assert_eq!(branch_name("COPL-1", "  ...  "), "copl-1");
        /* Whole words: the one that would pass 40 characters is left out, not cut. */
        assert_eq!(
            branch_name("COPL-81", "Level pill: the level's colour on its leftmost filled dot"),
            "copl-81-level-pill-the-level-s-colour-on-its"
        );
        assert_eq!(branch_name("A-1", &"x".repeat(60)), format!("a-1-{}", "x".repeat(40)));
        assert_eq!(branch_name("A-2", "Ünïcode & émoji 🎉 ok"), "a-2-n-code-moji-ok");
        assert!(branch_name("COPL-3", &"word ".repeat(30)).len() <= "copl-3-".len() + 40);
        assert!(!branch_name("COPL-3", &"word ".repeat(30)).ends_with('-'));
    }

    #[test]
    fn a_plain_remote_gets_a_safe_folder() {
        assert_eq!(git_dir_name("codeberg.org/me/proj"), "git/codeberg.org/me/proj");
        assert_eq!(git_dir_name("/srv/git/proj"), "git/srv/git/proj");
        assert_eq!(git_dir_name("host/a b/../c~d"), "git/host/a-b/-/c-d");
        assert!(paths(Path::new("/c"), &git_dir_name("/srv/git/proj"), "COPL-1").is_ok());
    }

    #[test]
    fn paths_refuse_what_could_escape() {
        let root = Path::new("/c");
        assert_eq!(
            paths(root, "berker-z/copland", "COPL-79").unwrap(),
            (
                PathBuf::from("/c/repos/berker-z/copland"),
                PathBuf::from("/c/work/COPL-79")
            )
        );
        assert!(paths(root, "../etc", "COPL-1").is_err());
        assert!(paths(root, "a/..", "COPL-1").is_err());
        /* Deeper is fine (a plain remote's git/<host>/<path>), one segment or a dot path is not. */
        assert!(paths(root, "a/b/c", "COPL-1").is_ok());
        assert!(paths(root, "ab", "COPL-1").is_err());
        assert!(paths(root, "a/./b", "COPL-1").is_err());
        assert!(paths(root, "a/b", "../x").is_err());
        assert!(paths(root, "a/b", "COPL-1/x").is_err());
        assert!(paths(root, "a/b", "COPL").is_err());
    }

    /// A bare repo with one commit on main, standing in for GitHub.
    async fn origin(root: &Path) -> String {
        let seed = root.join("seed");
        std::fs::create_dir_all(&seed).unwrap();
        for args in [
            vec!["init", "--quiet", "-b", "main"],
            vec![
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "first",
            ],
        ] {
            git(&seed, &args).await.unwrap();
        }
        let bare = root.join("origin.git").to_string_lossy().to_string();
        git(root, &["clone", "--quiet", "--bare", &seed.to_string_lossy(), &bare])
            .await
            .unwrap();
        bare
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("copland-ws-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn a_task_gets_a_worktree_once_and_keeps_it() {
        let root = scratch("keep");
        let remote = origin(&root).await;
        let code = root.join("code");

        let first = realize(&code, &remote, "o/r", "COPL-5", "Do the thing").await.unwrap();
        assert!(first.fresh);
        assert_eq!(first.branch, "copl-5-do-the-thing");
        assert_eq!(first.target, "origin/main");
        assert_eq!(first.dir, code.join("work/COPL-5"));
        let head = git(&first.dir, &["rev-parse", "HEAD"]).await.unwrap();
        assert_eq!(head, first.base);

        /* A run commits; the next run finds the same worktree, branch and base, with the commit. */
        git(
            &first.dir,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "work",
            ],
        )
        .await
        .unwrap();
        let again = realize(&code, &remote, "o/r", "COPL-5", "A new title").await.unwrap();
        assert!(!again.fresh);
        assert_eq!(again.branch, first.branch);
        assert_eq!(again.base, first.base);
        assert_ne!(git(&again.dir, &["rev-parse", "HEAD"]).await.unwrap(), first.base);

        /* Two tasks share the clone, each with its own worktree. */
        let other = realize(&code, &remote, "o/r", "COPL-6", "Other").await.unwrap();
        assert_eq!(other.clone, first.clone);
        assert_ne!(other.dir, first.dir);

        /* Removed, then wanted again: back on the same branch, commit and all. The shared build
        output stays while another worktree of the repo is there. */
        let build = build_dir(&code, "o/r").unwrap();
        assert_eq!(build, code.join("build/o/r"));
        std::fs::create_dir_all(build.join("debug")).unwrap();
        assert!(remove(&code, "o/r", "COPL-6").await.unwrap());
        assert!(!other.dir.exists());
        assert!(build.join("debug").exists());
        assert!(!remove(&code, "o/r", "COPL-6").await.unwrap());
        /* The sweep's list: worktrees only, by key, with the repo each belongs to. */
        std::fs::create_dir_all(code.join("work/notes")).unwrap();
        std::fs::create_dir_all(code.join("work/COPL-8")).unwrap();
        assert_eq!(worktrees(&code), vec![("COPL-5".to_string(), "o/r".to_string())]);
        assert!(worktrees(&root.join("nowhere")).is_empty());
        std::fs::remove_dir_all(&first.dir).unwrap();
        let back = realize(&code, &remote, "o/r", "COPL-5", "Whatever").await.unwrap();
        assert!(!back.fresh);
        assert_eq!(back.branch, "copl-5-do-the-thing");
        assert_eq!(git(&back.dir, &["log", "-1", "--format=%s"]).await.unwrap(), "work");
        /* The repo's last worktree takes its build output with it. */
        assert!(remove(&code, "o/r", "COPL-5").await.unwrap());
        assert!(!build.exists());
        assert!(build_dir(&code, "../x").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    async fn commit(dir: &Path, files: &[(&str, &str)], message: &str) {
        for (name, text) in files {
            std::fs::write(dir.join(name), text).unwrap();
            git(dir, &["add", name]).await.unwrap();
        }
        git(
            dir,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "--quiet",
                "-m",
                message,
            ],
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn changed_files_are_the_tasks_own() {
        let root = scratch("changed");
        let remote = origin(&root).await;
        let elsewhere = root.join("elsewhere");
        git(&root, &["clone", "--quiet", &remote, &elsewhere.to_string_lossy()])
            .await
            .unwrap();
        commit(&elsewhere, &[("old.txt", "1"), ("main.txt", "1")], "before").await;
        git(&elsewhere, &["push", "--quiet", "origin", "main"]).await.unwrap();

        let code = root.join("code");
        let ws = realize(&code, &remote, "o/r", "COPL-11", "Changes").await.unwrap();
        /* Committed, an uncommitted edit to a tracked file, an untracked file, and an ignored one. */
        commit(&ws.dir, &[("mine.txt", "1"), (".gitignore", "ignored.txt\n")], "mine").await;
        std::fs::write(ws.dir.join("old.txt"), "2").unwrap();
        std::fs::write(ws.dir.join("new file .txt"), "1").unwrap();
        std::fs::write(ws.dir.join("ignored.txt"), "1").unwrap();

        /* Main moves on and is merged in: what it changed is not the task's. */
        commit(&elsewhere, &[("theirs.txt", "1"), ("main.txt", "2")], "theirs").await;
        git(&elsewhere, &["push", "--quiet", "origin", "main"]).await.unwrap();
        git(&ws.dir, &["fetch", "--quiet", "origin"]).await.unwrap();
        git(
            &ws.dir,
            &[
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "merge",
                "--quiet",
                "--no-edit",
                "origin/main",
            ],
        )
        .await
        .unwrap();

        let changes = changed_files(&ws).await.unwrap();
        assert_eq!(
            changes.files,
            vec![".gitignore", "mine.txt", "new file .txt", "old.txt"]
        );
        assert_eq!(changes.base, git(&ws.dir, &["rev-parse", "origin/main"]).await.unwrap());
        assert!(!changes.truncated);

        /* No merge base (a target that isn't there): the workspace's base stands in. */
        let lost = Workspace {
            target: "origin/nowhere".into(),
            ..ws.clone()
        };
        assert_eq!(changed_files(&lost).await.unwrap().base, ws.base);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn changes_are_kept_as_the_worker_keeps_them() {
        let many: Vec<String> = (0..FILES_CAP + 2).rev().map(|i| format!("f{i:04}")).collect();
        let c = capped("b".into(), many.iter().map(String::as_str).chain(["f0000", ""]));
        assert_eq!(c.files.len(), FILES_CAP);
        assert_eq!(c.files[0], "f0000");
        assert!(c.truncated);
        let long = "x".repeat(FILE_MAX + 1);
        let c = capped("b".into(), ["b", "a\\b", "tab\there", long.as_str(), "a"].into_iter());
        assert_eq!(c.files, vec!["a", "b"]);
        assert!(!c.truncated);
    }

    /// COPL-272: in a lane every task is on the story's one branch, and each reports the files of
    /// the commits that name it, plus what is uncommitted; main merged in counts for none. A
    /// worker's worktree is measured against the merge base as ever.
    #[tokio::test]
    async fn a_lane_tasks_files_are_its_own_commits() {
        let root = scratch("story");
        let remote = origin(&root).await;
        let code = root.join("code");
        let ws = lane(&code, &remote, "o/r", "COPL-227").await.unwrap();
        assert_eq!(current_branch(&ws.dir).await, None);
        git(&ws.dir, &["switch", "--quiet", "-c", "copl-227-the-story", "origin/main"]).await.unwrap();
        let on = |key: &str| Workspace { key: key.into(), ..ws.clone() };

        commit(&ws.dir, &[("a.txt", "1")], "COPL-228: the first").await;
        commit(&ws.dir, &[("a2.txt", "1")], "more of copl-228").await;
        assert_eq!(changed_files(&on("COPL-228")).await.unwrap().files, vec!["a.txt", "a2.txt"]);

        commit(&ws.dir, &[("b.txt", "1"), ("a.txt", "2")], "COPL-229: the second").await;
        std::fs::write(ws.dir.join("c.txt"), "1").unwrap();
        let second = changed_files(&on("COPL-229")).await.unwrap();
        assert_eq!(second.files, vec!["a.txt", "b.txt", "c.txt"]);
        assert_eq!(second.base, git(&ws.dir, &["rev-parse", "origin/main"]).await.unwrap());
        assert!(names("COPL-229: the second", "copl-229"));
        assert!(!names("COPL-2290", "COPL-229") && !names("XCOPL-229", "COPL-229"));
        assert_eq!(branch_messages(&ws).await.len(), 3);
        assert!(branch_messages(&ws).await[0].starts_with("COPL-229"));

        /* A worker's worktree is never measured by commits. */
        let worker = Workspace { lane: false, ..ws.clone() };
        assert_eq!(changed_files(&worker).await.unwrap().files, vec!["a.txt", "a2.txt", "b.txt", "c.txt"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// COPL-244: a story that depends on a closed one carries on in its lane worktree, moved to
    /// its own place and detached at the default branch as fetched now. What was left uncommitted
    /// goes, ignored build output stays, and the branch it was left on goes. With a worktree of
    /// its own already, or nothing to carry on from, nothing is touched.
    #[tokio::test]
    async fn a_lane_carries_on_in_the_worktree_of_the_story_it_waited_on() {
        let root = scratch("lane-from");
        let remote = origin(&root).await;
        let code = root.join("code");
        let a = lane(&code, &remote, "o/r", "COPL-226").await.unwrap();
        git(&a.dir, &["switch", "--quiet", "-c", "copl-230-last", "origin/main"]).await.unwrap();
        commit(&a.dir, &[(".gitignore", "build/\n"), ("done.txt", "1")], "last").await;
        std::fs::create_dir_all(a.dir.join("build")).unwrap();
        std::fs::write(a.dir.join("build/out"), "1").unwrap();
        std::fs::write(a.dir.join("stray.txt"), "1").unwrap();

        let b = lane_from(&code, &remote, "o/r", "COPL-227", "COPL-226").await.unwrap().unwrap();
        assert_eq!(b.dir, code.join("work/COPL-227"));
        assert!(!a.dir.exists());
        assert!(b.lane && b.fresh && b.after.as_deref() == Some("COPL-226"));
        assert_eq!(current_branch(&b.dir).await, None);
        assert_eq!(
            git(&b.dir, &["rev-parse", "HEAD"]).await.unwrap(),
            git(&b.dir, &["rev-parse", "origin/main"]).await.unwrap()
        );
        assert_eq!(b.base, git(&b.dir, &["rev-parse", "origin/main"]).await.unwrap());
        assert!(b.dir.join("build/out").exists(), "ignored build output stays");
        assert!(!b.dir.join("stray.txt").exists(), "what was left uncommitted goes");
        assert!(git(&b.clone, &["rev-parse", "--verify", "--quiet", "refs/heads/copl-230-last"]).await.is_err());

        /* Its own worktree already, or nothing to carry on from: left alone. */
        assert!(lane_from(&code, &remote, "o/r", "COPL-227", "COPL-226").await.unwrap().is_none());
        assert!(lane_from(&code, &remote, "o/r", "COPL-228", "COPL-999").await.unwrap().is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// COPL-236: a story's lane gets one worktree under the story's key, on no branch of its own;
    /// its run makes the tasks' branches there, and a later run finds it on the one it was left
    /// on. It goes like a task's, its last task's local branch with it.
    #[tokio::test]
    async fn a_lane_has_one_worktree_its_run_branches_in() {
        let root = scratch("lane");
        let remote = origin(&root).await;
        let code = root.join("code");

        let ws = lane(&code, &remote, "o/r", "COPL-227").await.unwrap();
        assert!(ws.fresh && ws.lane && !ws.read_only);
        assert_eq!(ws.dir, code.join("work/COPL-227"));
        assert_eq!(ws.branch, "HEAD");
        let main = git(&ws.clone, &["rev-parse", "origin/main"]).await.unwrap();
        assert_eq!(ws.base, main);
        assert_eq!(git(&ws.dir, &["rev-parse", "HEAD"]).await.unwrap(), main);
        /* No branch names the story, so nothing links it as the story's code. */
        assert_eq!(existing_branch(&ws.clone, "COPL-227").await.unwrap(), None);

        /* The run makes a task's branch itself, from main, and commits on it. */
        git(&ws.dir, &["switch", "--quiet", "-c", "copl-240-first", "origin/main"])
            .await
            .unwrap();
        commit(&ws.dir, &[("a.txt", "a")], "first task").await;
        let again = lane(&code, &remote, "o/r", "COPL-227").await.unwrap();
        assert!(!again.fresh);
        assert_eq!(again.dir, ws.dir);
        assert_eq!(again.branch, "copl-240-first");
        assert_eq!(worktrees(&code), vec![("COPL-227".to_string(), "o/r".to_string())]);

        assert!(remove(&code, "o/r", "COPL-227").await.unwrap());
        assert!(!ws.dir.exists());
        assert_eq!(existing_branch(&ws.clone, "COPL-240").await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// COPL-266: work moves between boxes through the remote alone. A story's branch and a task's,
    /// pushed from one box's code_dir, are picked up in another's, whose new worktree goes on them
    /// and says it came from the pushed branch; what wasn't pushed stays behind. Back on the first
    /// box, its own branches are no "pushed" pickup.
    #[tokio::test]
    async fn a_branch_pushed_from_one_box_is_picked_up_on_another() {
        let root = scratch("boxes");
        let remote = origin(&root).await;
        let (a, b) = (root.join("box-a"), root.join("box-b"));

        /* Box A: the lane makes the story's branch, commits a task and pushes it, then leaves one file uncommitted. */
        let ws = lane(&a, &remote, "o/r", "COPL-262").await.unwrap();
        assert!(ws.handoff.is_none());
        git(&ws.dir, &["switch", "--quiet", "-c", "copl-262-box-switch", "origin/main"])
            .await
            .unwrap();
        commit(&ws.dir, &[("pushed.txt", "p")], "COPL-263: the switch").await;
        git(&ws.dir, &["push", "--quiet", "-u", "origin", "copl-262-box-switch"])
            .await
            .unwrap();
        std::fs::write(ws.dir.join("unpushed.txt"), "u").unwrap();
        let pushed = git(&ws.dir, &["rev-parse", "HEAD"]).await.unwrap();

        /* Box B has no worktree for it: it makes one on the story's branch as pushed. */
        let moved = lane(&b, &remote, "o/r", "COPL-262").await.unwrap();
        assert!(moved.fresh && moved.lane);
        assert_eq!(moved.branch, "copl-262-box-switch");
        assert_eq!(git(&moved.dir, &["rev-parse", "HEAD"]).await.unwrap(), pushed);
        assert_eq!(moved.handoff, Some(Handoff::pushed("COPL-262")));
        assert!(moved.dir.join("pushed.txt").exists() && !moved.dir.join("unpushed.txt").exists());
        assert_eq!(
            git(&moved.dir, &["rev-parse", "--abbrev-ref", "@{upstream}"]).await.unwrap(),
            "origin/copl-262-box-switch"
        );
        /* A later run on box B finds that worktree, no pickup. */
        assert!(lane(&b, &remote, "o/r", "COPL-262").await.unwrap().handoff.is_none());

        /* A lone task the same way. */
        let task = realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        commit(&task.dir, &[("fix.txt", "f")], "COPL-9: fix").await;
        git(&task.dir, &["push", "--quiet", "-u", "origin", &task.branch]).await.unwrap();
        let there = realize(&b, &remote, "o/r", "COPL-9", "Fix it, renamed").await.unwrap();
        assert_eq!(there.branch, "copl-9-fix-it");
        assert!(there.dir.join("fix.txt").exists());
        assert_eq!(there.handoff, Some(Handoff::pushed("COPL-9")));

        /* Box A again, its worktree gone but its local branch kept: not a pickup from the remote. */
        git(&task.clone, &["worktree", "remove", "--force", &task.dir.to_string_lossy()])
            .await
            .unwrap();
        let back = realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        assert_eq!(back.branch, "copl-9-fix-it");
        assert!(back.handoff.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    async fn head(dir: &Path) -> String {
        git(dir, &["rev-parse", "HEAD"]).await.unwrap()
    }

    async fn push(dir: &Path) {
        git(dir, &["push", "--quiet", "origin", "HEAD"]).await.unwrap();
    }

    /// COPL-295: a task goes A → B → A between boxes through the remote. Back on A, a worktree
    /// kept there is fast-forwarded when it is clean and only behind; one ahead keeps its
    /// commits; one that diverged, or is behind with uncommitted or untracked changes, is left
    /// exactly as it was and reported. Nothing is ever reset, discarded or pushed.
    #[tokio::test]
    async fn a_worktree_kept_on_a_box_is_reconciled_when_work_comes_back() {
        let root = scratch("reconcile");
        let remote = origin(&root).await;
        let (a, b) = (root.join("box-a"), root.join("box-b"));

        /* A starts the task and pushes; B picks it up, goes on and pushes. */
        let on_a = realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        assert_eq!(on_a.reconciled, None);
        commit(&on_a.dir, &[("a.txt", "1")], "COPL-9: on a").await;
        push(&on_a.dir).await;
        let on_b = realize(&b, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        assert_eq!(on_b.reconciled, None, "a branch made from the remote alone is the pushed one");
        commit(&on_b.dir, &[("b.txt", "1")], "COPL-9: on b").await;
        push(&on_b.dir).await;
        let b_head = head(&on_b.dir).await;

        /* Back on A: clean and behind, so fast-forwarded to B's work. */
        let a_head = head(&on_a.dir).await;
        let back = realize(&a, &remote, "o/r", "COPL-9", "Fix it, renamed").await.unwrap();
        assert_eq!(
            back.reconciled,
            Some(Reconciled::FastForwarded {
                branch: "copl-9-fix-it".into(),
                from: a_head,
                to: b_head.clone()
            })
        );
        assert_eq!(head(&back.dir).await, b_head);
        assert!(back.dir.join("b.txt").exists());
        assert_eq!(back.branch, "copl-9-fix-it");
        /* Up to date now: nothing to say. */
        assert_eq!(realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap().reconciled, None);

        /* A commits without pushing: ahead, kept. */
        commit(&back.dir, &[("ahead.txt", "1")], "COPL-9: unpushed").await;
        let ahead_head = head(&back.dir).await;
        let ahead = realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        assert_eq!(ahead.reconciled, Some(Reconciled::Ahead { branch: "copl-9-fix-it".into(), ahead: 1 }));
        assert_eq!(head(&ahead.dir).await, ahead_head);

        /* B pushes more meanwhile: diverged, nothing moved, the unpushed commit and an uncommitted edit kept. */
        commit(&on_b.dir, &[("b2.txt", "1")], "COPL-9: more on b").await;
        push(&on_b.dir).await;
        std::fs::write(ahead.dir.join("a.txt"), "edited").unwrap();
        let diverged = realize(&a, &remote, "o/r", "COPL-9", "Fix it").await.unwrap();
        assert_eq!(
            diverged.reconciled,
            Some(Reconciled::Diverged {
                branch: "copl-9-fix-it".into(),
                ahead: 1,
                behind: 1,
                dirty: true
            })
        );
        assert_eq!(head(&diverged.dir).await, ahead_head);
        assert_eq!(std::fs::read_to_string(diverged.dir.join("a.txt")).unwrap(), "edited");
        assert_ne!(
            git(&diverged.dir, &["rev-parse", "origin/copl-9-fix-it"]).await.unwrap(),
            ahead_head,
            "nothing was pushed"
        );

        /* Another task: behind, with an untracked file, then with a tracked edit: never moved. */
        let t = realize(&a, &remote, "o/r", "COPL-10", "Other").await.unwrap();
        commit(&t.dir, &[("t.txt", "1")], "COPL-10: a").await;
        push(&t.dir).await;
        let tb = realize(&b, &remote, "o/r", "COPL-10", "Other").await.unwrap();
        commit(&tb.dir, &[("t.txt", "2")], "COPL-10: b").await;
        push(&tb.dir).await;
        let t_head = head(&t.dir).await;
        std::fs::write(t.dir.join("t.txt"), "local").unwrap();
        let dirty = realize(&a, &remote, "o/r", "COPL-10", "Other").await.unwrap();
        assert_eq!(dirty.reconciled, Some(Reconciled::BehindDirty { branch: "copl-10-other".into(), behind: 1 }));
        assert_eq!(head(&dirty.dir).await, t_head);
        assert_eq!(std::fs::read_to_string(dirty.dir.join("t.txt")).unwrap(), "local");
        git(&dirty.dir, &["checkout", "--quiet", "--", "t.txt"]).await.unwrap();
        std::fs::write(dirty.dir.join("scratch.txt"), "mine").unwrap();
        let untracked = realize(&a, &remote, "o/r", "COPL-10", "Other").await.unwrap();
        assert!(matches!(untracked.reconciled, Some(Reconciled::BehindDirty { .. })));
        assert_eq!(head(&untracked.dir).await, t_head);
        assert!(untracked.dir.join("scratch.txt").exists());

        /* Its worktree gone, its local branch kept and behind: the new worktree is brought up to date. */
        std::fs::remove_file(untracked.dir.join("scratch.txt")).unwrap();
        git(&untracked.clone, &["worktree", "remove", "--force", &untracked.dir.to_string_lossy()])
            .await
            .unwrap();
        let again = realize(&a, &remote, "o/r", "COPL-10", "Other").await.unwrap();
        assert!(matches!(again.reconciled, Some(Reconciled::FastForwarded { .. })));
        assert_eq!(head(&again.dir).await, head(&tb.dir).await);
        assert!(again.handoff.is_none(), "a local branch is no pickup from the remote");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// COPL-295: the task's branch under another name. A worktree here on a branch never pushed,
    /// with nothing of its own, moves to the branch pushed for the key from elsewhere (its title
    /// changed in between); with work of its own it stays and is reported. A lane left detached
    /// moves to its story's branch, never to one of its tasks'.
    #[tokio::test]
    async fn a_branch_pushed_under_another_name_is_taken_only_when_nothing_is_lost() {
        let root = scratch("renamed");
        let remote = origin(&root).await;
        let (a, b) = (root.join("box-a"), root.join("box-b"));

        /* A made the task's worktree and never pushed; B, with nothing on the remote, made its own under the new title. */
        let old = realize(&a, &remote, "o/r", "COPL-11", "Old title").await.unwrap();
        let new = realize(&b, &remote, "o/r", "COPL-11", "New title").await.unwrap();
        commit(&new.dir, &[("n.txt", "1")], "COPL-11: b").await;
        push(&new.dir).await;
        let moved = realize(&a, &remote, "o/r", "COPL-11", "New title").await.unwrap();
        assert_eq!(
            moved.reconciled,
            Some(Reconciled::Switched {
                from: Some("copl-11-old-title".into()),
                to: "copl-11-new-title".into()
            })
        );
        assert_eq!(moved.branch, "copl-11-new-title");
        assert_eq!(head(&moved.dir).await, head(&new.dir).await);
        assert!(git(&old.clone, &["rev-parse", "--verify", "--quiet", "refs/heads/copl-11-old-title"]).await.is_ok());

        /* The same with a commit of its own on the old branch: left where it is. */
        let own = realize(&a, &remote, "o/r", "COPL-12", "Old").await.unwrap();
        commit(&own.dir, &[("o.txt", "1")], "COPL-12: a").await;
        let own_head = head(&own.dir).await;
        let other = realize(&b, &remote, "o/r", "COPL-12", "New").await.unwrap();
        commit(&other.dir, &[("x.txt", "1")], "COPL-12: b").await;
        push(&other.dir).await;
        let kept = realize(&a, &remote, "o/r", "COPL-12", "New").await.unwrap();
        assert_eq!(
            kept.reconciled,
            Some(Reconciled::OtherBranch {
                branch: Some("copl-12-old".into()),
                pushed: "copl-12-new".into(),
                dirty: false
            })
        );
        assert_eq!(head(&kept.dir).await, own_head);

        /* A lane left detached on A; B pushes the story's branch, and a task branch of its own. */
        let lane_a = lane(&a, &remote, "o/r", "COPL-20").await.unwrap();
        let lane_b = lane(&b, &remote, "o/r", "COPL-20").await.unwrap();
        git(&lane_b.dir, &["switch", "--quiet", "-c", "copl-21-a-task", "origin/main"]).await.unwrap();
        commit(&lane_b.dir, &[("task.txt", "1")], "COPL-21: wrong branch").await;
        push(&lane_b.dir).await;
        assert_eq!(lane(&a, &remote, "o/r", "COPL-20").await.unwrap().reconciled, None, "a task's branch is not its story's");
        git(&lane_b.dir, &["switch", "--quiet", "-c", "copl-20-the-story", "origin/main"]).await.unwrap();
        commit(&lane_b.dir, &[("s.txt", "1")], "COPL-21: on the story").await;
        push(&lane_b.dir).await;
        let story = lane(&a, &remote, "o/r", "COPL-20").await.unwrap();
        assert_eq!(story.reconciled, Some(Reconciled::Switched { from: None, to: "copl-20-the-story".into() }));
        assert_eq!(story.branch, "copl-20-the-story");
        assert_eq!(story.dir, lane_a.dir);
        assert_eq!(head(&story.dir).await, head(&lane_b.dir).await);

        /* A story whose branch exists already doesn't take over the worktree of the one it waited on. */
        git(&lane_b.dir, &["switch", "--quiet", "-c", "copl-30-next", "origin/main"]).await.unwrap();
        push(&lane_b.dir).await;
        assert!(lane_from(&a, &remote, "o/r", "COPL-30", "COPL-11").await.unwrap().is_none());
        assert!(moved.dir.exists(), "COPL-11's worktree is where it was");
        let next = lane(&a, &remote, "o/r", "COPL-30").await.unwrap();
        assert_eq!(next.branch, "copl-30-next");
        assert_eq!(next.handoff, Some(Handoff::pushed("COPL-30")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_lead_reads_the_clone_at_the_default_branch() {
        let root = scratch("view");
        let remote = origin(&root).await;
        let code = root.join("code");
        /* A task's worktree first, so the clone exists with a task branch checked out elsewhere. */
        let ws = realize(&code, &remote, "o/r", "COPL-8", "Some work").await.unwrap();
        let view = view(&code, &remote, "o/r", "COPL-9").await.unwrap();
        assert!(view.read_only && !ws.read_only);
        assert_eq!(view.dir, ws.clone);
        assert_eq!(view.target, "origin/main");
        assert_eq!(view.base, git(&ws.clone, &["rev-parse", "origin/main"]).await.unwrap());
        /* Detached at the default branch, so nothing a lead might do there lands on a branch. */
        assert_eq!(
            git(&view.dir, &["rev-parse", "--abbrev-ref", "HEAD"]).await.unwrap(),
            "HEAD"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_branch_pushed_from_elsewhere_is_picked_up() {
        let root = scratch("pushed");
        let remote = origin(&root).await;
        let elsewhere = root.join("elsewhere");
        git(&root, &["clone", "--quiet", &remote, &elsewhere.to_string_lossy()])
            .await
            .unwrap();
        for args in [
            vec!["switch", "--quiet", "-c", "copl-7-started-elsewhere"],
            vec![
                "-c",
                "user.email=t@t",
                "-c",
                "user.name=t",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "theirs",
            ],
            vec!["push", "--quiet", "origin", "copl-7-started-elsewhere"],
        ] {
            git(&elsewhere, &args).await.unwrap();
        }
        /* Not COPL-70's branch: whole keys only. */
        let code = root.join("code");
        let ws = realize(&code, &remote, "o/r", "COPL-7", "Started elsewhere")
            .await
            .unwrap();
        assert!(!ws.fresh);
        assert_eq!(ws.branch, "copl-7-started-elsewhere");
        assert_eq!(git(&ws.dir, &["log", "-1", "--format=%s"]).await.unwrap(), "theirs");
        let seventy = realize(&code, &remote, "o/r", "COPL-70", "Seventy").await.unwrap();
        assert!(seventy.fresh);
        assert_eq!(seventy.branch, "copl-70-seventy");
        let _ = std::fs::remove_dir_all(&root);
    }
}
