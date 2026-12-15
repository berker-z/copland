# CI, the merge lock and GitHub's merge queue

Deferred on 2026-12-15. This is where the question was left, so it can be picked up without redoing the measuring.

## Where the time goes

Four coding runs measured on 2026-12-15 (COPL-313, COPL-314's two sessions, COPL-317), from their Claude Code transcripts:

| run | total | waiting on GitHub CI | full local checks |
|---|---|---|---|
| COPL-313 | 3.8m | 1.3m | 0.8m |
| COPL-314, 2nd session | 2.8m | 1.4m | 0.7m |
| COPL-317 | 7.8m | 2.4m | 2.9m |

The CI itself is quick. `ci` (typecheck, check, check:reads, build) takes about 1m20s, `daemon-ci` about 2m and only on daemon PRs, `nix-ci` 25s when the flake changes. None of it is boilerplate. What was wrong was how often it ran: before COPL-318 the same suite ran up to five times for one story (after each task, after bringing in main, on GitHub, on deploy). COPL-318 cut the local runs to one, at the end, on the work with main brought in.

What's left is the wait for GitHub CI, done while holding the merge lock (`src/domain/mergeLock.ts`, 30 minutes at most). Holding the lock is the real cost: every other run that's ready to land queues behind someone else's CI. COPL-314's first session found the lock held by COPL-317, handed off and needed a second session to land.

## What each check catches

- **Local checks on the merged result** catch "my change plus what just landed on main breaks". Main moving is what puts this at risk.
- **GitHub CI on the pushed branch** catches "it passes in my worktree but not in the commit", a file never committed for instance. It is also the only place `daemon-ci`'s install tests (Arch, Fedora, Ubuntu containers) and Codex sandbox tests run.
- **Deploy** (`npm run deploy`: check, build, migrations) catches anything else before it goes live. It doesn't test the daemon.

`main` has no branch protection. Agents wait for CI only because the claim's rules (`src/worker/work.ts`) say so.

## Options

**A. Leave it.** Lock, bring in main, local checks, push, wait for CI, merge, release. Simple and correct: main can't move while the lock is held, so CI tests exactly what lands. Costs 1.5 to 2.5 minutes of lock per task.

**B. CI before the lock.** Push and let CI go green first, then take the lock, fetch, and:
- main didn't move: merge at once. The lock is held for seconds.
- main moved: bring it in, run the local checks, and merge on those. GitHub CI on the branch has already ruled out the missing-file case, and git brings main in, not the worktree, so the only new risk is the combination, which the local run covers. Deploy stays as the last guard.

The gain depends on how often main moves while a run is in CI. With one run at a time, almost never. With several lanes going, often, and then B is close to A. A small change to the claim's rules and the merge lock's `next` text, no infrastructure.

**C. GitHub's merge queue.** The standard answer to this problem. PRs join a queue; GitHub tests each one combined with the ones ahead of it and merges them in order, so nobody holds a lock while waiting. It needs:
- branch protection (a rule or ruleset) with "Require merge queue" and the required checks;
- the workflows to run on `merge_group` as well as `pull_request`, or the queue never sees its checks;
- Copland's merge lock to step back: agents would add the PR to the queue (`gh pr merge --auto`) instead of merging, and the lock's ordering and `merge_lock check` would mostly go.

Not checked: whether a repo owned by a personal account (berker-z/copland is one) can use it at all. GitHub's merge queue pages don't say. The common understanding is that it needs an organization-owned repo, which would mean moving the repo to an organization: a new URL, the flake input in dotfiles, Cachix and the webhook. Check this first.

## Leaning

C if it's available without moving the repo, since it replaces our own lock with something GitHub maintains. If it isn't, B, but only after watching how often main moves during a CI wait. Track that with a few weeks of runs before deciding: the merge lock's history has who held it and when, and a merge landing while another run waited in CI is the case that matters.
