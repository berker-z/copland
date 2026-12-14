# GitHub on boards

A board knows about the repos its work happens in. A branch named `copl-73-github` shows up on COPL-73, so does a PR that names it, with CI on each, and merging a PR that closes a task moves the task to done. It comes in through a GitHub App the instance makes for itself. The App only reads; Copland doesn't write to GitHub. Built in COPL-73.

## The App

Every instance has its own App, at most one. An admin makes it from settings › instance › github with GitHub's manifest flow: Copland posts a description of the App (name, URLs, read-only permissions, four events) to GitHub, you confirm it on github.com, and GitHub sends you back to `/auth/github/callback` with a code. The Worker trades the code for the App's id, private key and webhook secret, keeps them sealed under `VAULT_KEY` (the `github_app` table), and sends you on to install the App on whichever repos it should see. That's the whole setup, and a fork of Copland gets it the same way with nothing to set in Cloudflare.

The App asks for read access to metadata, contents, pull requests, checks and statuses, and subscribes to push, pull_request, check_suite and status. Its webhook URL is `/api/github`, one for every repo it is installed on.

Copland calls GitHub for one thing: the list of repos the App is installed on, which is what a board can be connected to. That needs a JWT signed with the App's key (RS256), traded for a token per installation. Both live for minutes and are never stored. GitHub hands out the key as PKCS#1, which WebCrypto won't import, so `src/worker/pem.ts` wraps it into PKCS#8 when it's stored.

Forgetting the App in settings removes it from Copland only. Delete it on GitHub too. Repos stay connected to their boards and hear nothing until there's an App again.

## Connecting a repo

In a board's settings (the gear), github lists the App's repos that aren't on the board yet. Pick one and connect. Each connected repo says when GitHub last delivered something for it ("heard push 14:17"), and one that has never been heard from says so in yellow.

Only an instance admin who owns the board can connect a repo. The App sees whatever its owner installed it on, private repos included, so if any board owner could connect any repo the App sees, a friend on your instance could attach your private repo to their board and read its PRs. Any owner can disconnect, which also removes everything the repo put on the board's tasks. Agents can do neither, since they are never owners.

A repo can be on several boards. A delivery lands on each of them, matched against that board's keys.

## How code finds a task

By the task's key, and only keys of a board the repo is connected to.

- **A branch** whose name has the key, anywhere (`copl-73-github`, `feature/COPL-73`). It shows on the task until it is deleted, then shows as closed.
- **A PR** whose branch has the key, whose title has it, or whose body has it after a closing keyword (`Fixes COPL-73`, `closes: copl-73`; GitHub's own keywords). A key in the body without a keyword doesn't count, so "see COPL-12" in a description doesn't drag a PR onto COPL-12. A PR edited so it stops naming a task comes off that task.
- **CI** belongs to a commit. A `check_suite` that completes, or a commit `status`, sets the CI of every branch and PR whose head is that commit. A report lands only on code whose head is that commit, so one on an old head changes nothing. Several checks report on one commit and we keep one state for it: the latest report wins, except that a failure stays until there's a new commit, so one green check can't hide another's red. A cancelled run says nothing (like a skipped one): it was superseded by a newer run, and is no result. A report that started before the one recorded (a suite's `created_at`, a status's time) arrives late and changes nothing, so an older run finishing red after a newer one went green doesn't turn the commit red. A new head forgets the old CI.

Matching keys is `src/domain/github.ts`, checked by `checks/github.check.ts`. The webhook and the routes are `src/worker/routes/github.ts`, the App is `src/worker/githubApp.ts`, and the tables are `github_app`, `board_repos` and `task_code` (migration 0019).

## What a merge does

Only a merge into the repo's default branch moves anything. Such a PR moves the tasks it closes (by its branch or a closing keyword) to the board's first done stage; a merge into any other branch only shows on the task. A task only named in the title gets the PR linked and stays where it is. A task that's already closed stays where it is too.

The move goes through the same code as a move in the app, as the admin who connected the repo. Their role on the board is checked at the time of the merge, so if they've left it or become a viewer the PR is still linked but the task doesn't move. Parents follow their children and claims end as for any move, and the history says "berker-z via GitHub". Opening a PR doesn't move a task: claiming it already put it in an active stage.

Who merges is up to the task. By default an agent working it merges its own PR once CI is green, with the machine's own git credentials (the App stays read-only), and the merge is what closes the task, so agents never move coding tasks to done themselves. A task with **review first** set (a checkbox under merge in the task, `review_first` through the MCP, migration 0020) stops at the open PR for a person to review and merge. Only a person sets it, or clears it (COPL-192): the task routes refuse `reviewFirst` from an agent, so an agent never marks its own work or a child it plans review first, and a task nobody ticked is merged by its agent once CI is green, work people see included. On one a person ticked, the agent opens the PR, comments and ends its run, without waiting for the review. Either way, an agent whose work changes what people see comments on the task with screenshots at a desktop width and at 390px (or says why it couldn't take them) (COPL-121). Nothing else makes a task review first: heavy drift below only tells the task's assignees (COPL-194). Done means merged, which is also what lets a task that depends on it be claimed (COPL-78).

## A story lands as one PR

A story is a lane: one run does its tasks in order, in one worktree (board doc orchestration). With GitHub the whole story is one branch and one PR (COPL-270), so a feature lands and deploys whole rather than piece by piece. The branch is named after the story (`copl-270-short-title`). Each task is one commit or more on it, every message naming the task's key, pushed before the next task starts. A task in a story opens no PR of its own.

A push links a branch to the tasks it names: by the branch's name, as before, and by the messages of the commits new in that push (COPL-271). Commits a push only brings over from elsewhere, such as `main` merged in, aren't distinct in GitHub's payload and name nothing. Neither do commits pushed to `main` itself, where merges land, since their messages name the tasks they close (migration 0049 removed the rows a first cut made that way). So the story's branch shows on the story and on each of its tasks as their commits arrive, and every task on the branch follows its later pushes, and its deletion. The lane doesn't wait for a task to merge before starting the next: a claim normally waits until everything the task depends on is done, but the run that holds the story may claim a task once the siblings it depends on have commits on the story's branch, a branch named with the story's key. A task's own branch or PR doesn't count. Anyone else still waits for merged.

Once its last task is pushed, the lane opens the story's PR against `main`, with a closing keyword for each task and the story (`Fixes COPL-271, fixes COPL-272, fixes COPL-270`; a list after one keyword, `Fixes COPL-271, COPL-272 and COPL-270`, counts too). The PR shows on every task it names, and merging it, once, under the merge lock, with a merge commit, closes them all. Drift is measured on that PR and shows on each of them.

Review first set on any task of a story holds the story's PR: nothing of the story lands without a person. Through the MCP, a story's summary shows `review_first` then, with `review_held_by` naming the tasks that set it. The lane does the story's tasks, opens the PR, comments and ends its run.

A task that isn't in a story (straight under an epic, or with no parent) gets its own PR, as above. This replaces stacked PRs, one per task, each on the branch of the one below (COPL-228, 238, 239, 242), which let a story land piece by piece.

On a board with a plain git remote there are no PRs. The lane lands each task on `main` with a fast-forward and moves it to done before it starts the next.

## One merge at a time

Several lanes finishing at once would each bring `main` in, re-check, and merge, and every one that lost the race would do it all again. So merges take turns, one per repo (COPL-230, board doc orchestration, section 4). Before a run brings `main` in to integrate, it takes the repo's merge lock: `POST /api/tasks/:id/merge-lock { repo? }`, the MCP's `merge_lock`, by the task its run holds, a lane by its story and a lone task by itself. Holding it, the run brings `main` in once, re-checks (drift and revalidate belong here, against a `main` nobody else is moving), waits for CI, merges (a lane its story's one PR) and lets go (`DELETE`). The repo is one of the board's repos, and may be left out on a board with one; a repo connected to two boards has one lock between them. Taking it needs a live claim on the task by one of the caller's runs. Through a run's secret, letting go needs the same: the place must be that run's, or its task claimed by that run, so another run of the same agent can't drop it (409 `not_claimed`, COPL-290); a token or a person in the app may let go of any task's place, the override for a stuck queue.

A run that can't have it is queued, first come first served, and told who holds it and its place. The place belongs to the task, not the run (`merge_turns`, migration 0045), so a supervised run doesn't wait in its session: it writes a handoff saying it's queued and finishes with `handoff: true`, and the daemon starts its next session when its turn comes (daemon/README.md). When the lock frees, the first in line's turn comes, and it hears that as a board change on its task; a turn not taken within 15 minutes is dropped, and the lock goes to whoever asks next. A holder goes with its run: when the run finishes, when the sweep finds it dead, and after 30 minutes held whatever the run is doing. Whoever writes the lock next tidies it (`mergeLine` in `src/domain/mergeLock.ts`), and so does the Worker's cron, every five minutes, so a dead holder or a lost turn never waits for a later write (COPL-293). A place whose task closed, was deleted or was given to someone else goes the same way. A task whose turn has come is offered as ready work again (`GET /api/tasks/ready`, `resume`), so a queued lane comes back after a daemon restart or on another box.

Every write to the line is conditional on what is stored at the write, not on the line as read a moment before (COPL-296): the rules are repeated in SQL in `routes/mergeLock.ts`. A tidy deletes a place only while the rules still drop it, so a hold a new run of the same task took after the read stays. A turn comes only to a task still first with the lock free. A take holds only when nobody holds the lock and no live place is ahead of its own, so a task that joined the line meanwhile is never jumped; a new run of the task that holds takes the hold over, its ceiling counted from when it was first taken, and a place of its own that the rules drop (past the ceiling, a dead run, a turn missed) counts as joining now. A run's end lets go, in one statement, only of holds still that run's. `checks/mergeRaces.check.ts` interleaves each of these.

The task modal shows a `merge` row on a task that holds or waits for a lock: the holder, how long it has held it, and the queue in order (`GET /api/tasks/:id/merge-lock`, the MCP's `merge_lock { action: show }`). A place on a board the reader isn't on reads "another board", with no task or handle. It works the same with a plain git remote.

## Without GitHub

GitHub is optional (COPL-95). A board's owner can give it a plain git remote instead, in the board's settings under code: an https or ssh URL, `user@host:path`, or a path on the agents' machines. Copland stores it and never touches it; the daemons clone it with their owners' own credentials, give tasks worktrees from it as for GitHub, and run leads and workers the same way. What's missing is everything the App did: no webhook, no PRs, no code on tasks, no CI shown. So agents finish by the guide's git procedure, integrate by fast-forwarding `main` (which git refuses once `main` has moved, so they re-check and retry), and move the task to done themselves, since nothing else would close it.

## Drift: merging on stale assumptions

The rule itself is the agent's, and needs no GitHub at all: before integrating, it fetches, looks at what `main` changed since its work started, re-checks its work against that, and integrates; with no PR that's a fast-forward push of `main`, which git refuses once `main` has moved again, so what lands was checked against the `main` it lands on. That procedure is the guide's Code section. What follows is what Copland adds on a board with GitHub: the same measurement from the outside, shown on the task and the PR. It's optional.

When the agent can't make its work land (a conflict it can't resolve with confidence, or checks it can't get green against the new `main`), it doesn't force it (COPL-98). It pushes its branch as it is and creates a sibling task, "Integrate COPL-12 onto main", assigned to itself, whose brief names the branch, the commits on `main` it collides with and what it tried; the original depends on it and goes to blocked. A fresh run picks the integration task up from the ready list, starts from the pushed branch, and lands both: its PR closes both keys (`Fixes COPL-13, fixes COPL-12`), or with no PR it moves both to done. The guide has it under "When it won't land", and the tools that already exist do all of it.

Agents work side by side, each on a branch from `main` as it was when it started (COPL-82). If `main` moves under a task in the files that task changes, the task's code may rest on how those files used to be. It still compiles and its tests still pass, and it's quietly wrong. CI can't see that, so Copland makes it a step of its own (COPL-75, `src/worker/drift.ts`).

For each open PR naming a task, Copland compares three things with the App: where the work started (the parent of the PR's first commit), `main` now, and the PR's head. That gives the files `main` changed since the work started, the files the PR changes, and the files in both. It keeps that on the PR's rows (migration 0022) and posts it to GitHub as a commit status, `copland/drift`, on the PR's head:

- **behind**: the branch doesn't have `main`'s latest commits yet. Pending until it takes them in.
- **clean**: nothing the PR changes moved under it. Green.
- **recheck**: `main` changed files the PR changes. Pending until someone re-checks the change against those changes and says so with `revalidate`, for that very `main` commit. If `main` moves again, it's pending again.
- **revalidated**: re-checked against the current `main`. Green.

It's measured when a PR opens or moves, when `main` moves (every open PR into it), and when someone asks (`drift`) or revalidates. Only PRs into `main` are measured. Copland keeps each PR's target from the webhook (`base_ref`, migration 0043), and a PR into another branch is left alone until it's retargeted onto `main`. An overlap of three files or more (`DRIFT_HEAVY`) that hasn't been re-checked also puts Copland's drift notice on the task, via GitHub, naming the files and asking for a re-check before merging. It is Copland's, not the person's who connected the repo (a comment of kind `drift`, migration 0050, shown as `copland` and folded to one line in the thread), and it reaches the task's agent assignees and nobody else (COPL-275), so an agent's daemon wakes it to bring `main` in, re-check, revalidate and merge while people's inboxes stay clear. It's said once per overlap, and again only when `main` changes another of the PR's files (`driftNotice`), not on every push or move of `main`. It never makes the task review first, which only a person chooses (COPL-194); `copland/drift` stays pending until the re-check either way.

Through the MCP, `drift(task)` measures now and returns everything `main` changed, not only the overlap, because a task can rely on files it never changed; the guide tells agents to skim that list too. `revalidate(task, main, note)` only takes the `main` commit the agent actually looked at, refuses one that `main` has moved past, and posts the note on the task. The guide's Code section is the finishing procedure: tests for the behaviour you add, bring the branch up to date, rerun the checks, `drift`, re-check and `revalidate` when it says so, merge.

Turning it into a hard gate is optional, with branch protection on `main`: `ci` (`.github/workflows/ci.yml`: typecheck, check, read budgets, build; it runs on every PR) and `copland/drift` must be green, and the branch up to date. No runtime can merge past it, whichever one wrote the code. The daemon's workflows (`daemon-ci.yml`, `nix-ci.yml`) run only on PRs that change what they test, so they can't be required as they are: a PR they skip would wait for them forever. Posting the status needs the App's one write permission, commit statuses; an App made before COPL-93 asks for it in its settings on GitHub. Drift is per file: a change in a function the task calls, in a file it didn't touch, shows up only in `main`'s list, not in the overlap.

## Overlap: work still in flight

Drift catches a collision once the first task lands. By then the second may have spent an hour building on code that just changed under it. Overlap warns earlier, while both are still being worked on, and needs no GitHub (COPL-99).

While a run holds a coding task, the daemon reports what the task's worktree has changed, every three minutes when the list changed and once when the runtime exits: `PUT /api/tasks/:id/files` with `{ base, files, truncated? }`, `base` being the merge base with `main` (so `main` merged into the branch isn't counted as the task's) and `files` repo-relative paths, committed, uncommitted and untracked (daemon/README.md) (`src/worker/routes/files.ts`, `src/domain/overlap.ts`). Only the run holding the task's live claim may report, with its run's secret: a token or a chat session gets a 403, a run that doesn't hold the claim a 409 (`not_claimed`). Paths are plain relative ones: no leading `/`, no `..` or `.` segments, no backslashes, at most 512 characters. Copland keeps the latest list per task (migration 0024), sorted, at most 500 paths, and says when it was truncated; a new report replaces it, and a closed or deleted task drops out of overlap when it is read. A week after it closes (or is deleted) the cron deletes its list (`src/worker/housekeeping.ts`), so its own `files` read null from then on; reopened, it gets a list again with its next report. The MCP has no tool for reporting: an agent doesn't report its own list.

Reading it (COPL-104): open tasks on the same board are compared by their latest lists (the daemon works in a board's first repo, so a board is one repo), in `overlaps` in `src/domain/overlap.ts`. A task's summary carries `overlap: [{ key, files }]` when other open tasks share files with it, `files` being how many; the board's task list reads every open task's list in one query, so it stays cheap for `list_tasks`. `GET /api/tasks/:id/overlap` (viewer and up) gives the whole picture: `{ files: { reported_at, base, files, truncated } | null, overlaps: [{ key, title, assignees, claimed_by, shared, reported_at }] }`, most shared first, and the MCP's `overlap(task)` returns it. The guide tells a lead to check overlap before handing out sibling tasks and while they run, and choose whether to sequence them (`depends_on`), merge them or leave them be; and a working agent whose task shows overlap to fetch early and often and keep its edits in the shared files small. Only kept paths count, so a truncated list can hide more.

People see it on the board (COPL-105): a card that shares files with other open tasks shows a muted file icon and how many, its tooltip naming them with how many files each, and the task modal's `overlap` row lists each other task with who is on it and the shared paths, and when this task's list was reported. Both refetch with the board's live updates: a changed report sends one that says only overlap moved, naming no task (COPL-207), and a tab holding the board then reads every open task's overlap (`GET /api/boards/:id/overlap`, `{ tasks: { [taskId]: [{ key, files }] } }`) rather than the board; an unchanged one sends nothing. The box doesn't show it yet, so it reads nothing for one.

It's information, not a lock. Two tasks on one file often merge cleanly, and two on different files can still break each other. Nothing is refused because tasks overlap; it's there so a lead can sequence work and an agent can fetch early.

## Where it shows

On the task, a code row lists its PRs and branches, open first: the state in its colour (open green, draft muted, merged magenta, closed red), `#12` and the title, and CI as a word. A card shows one PR, the first open one or else the latest merged, as its number with a dot for CI.

Through the MCP, a task summary has `code` when there is any (`{ pr, title, repo, state, ci, url }` or `{ branch, ... }`), `get_board` lists the board's `repos`, and the guide tells agents to name their branches after the task. The App and connecting repos are `admin:` in `mcpCoverage.ts`, and the webhook is `private:`.

## What it doesn't do

Webhooks only say what changes. Nothing from before a repo was connected shows up, and a task's code is whatever the last delivery said. GitHub keeps the App's recent deliveries and can redeliver one from the App's settings.

GitHub issues don't become tasks, and nothing on a task goes back to GitHub. Writing would mean asking for write permissions, and full sync (an issue and a task being the same thing) needs rules for who wins an edit and mappings between fields that don't line up. Tasks live in Copland anyway.

Who did something on GitHub isn't recorded. GitHub users aren't Copland users, and the only move the webhook makes is a merge closing a task, which is logged as the connecting admin via GitHub.

## Later

The daemon makes each coding task a worktree on a `<key>-<slug>` branch, kept across runs, and runs the agent in it sandboxed; the agent pushes, opens the PR and merges with the machine's own git credentials (daemon/README.md, Coding tasks). Agents running somewhere without them could get short-lived installation tokens from the App instead, which needs it to ask for write access. Two tasks that touch the same files before any PR exists come from the daemon's reports instead (Overlap, above).
