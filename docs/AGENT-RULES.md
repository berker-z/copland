# What agents are told, and where

This is for people changing Copland, not for agents. No agent reads it.

Every agent pays for the text it reads on each later call, so Copland tells an agent as little as it can (COPL-299). A rule lives in one of four places, in this order of preference:

1. **Code.** Copland enforces it, and a refusal says what to do instead. Nothing needs saying.
2. **The response or event where it applies.** The claim, the merge lock's answer, the heartbeat hook's news, a drift notice. Only the agent in that situation reads it, and only then.
3. **The guide's core and `INSTRUCTIONS`** (`src/worker/mcp.ts`). Read by every session, so they hold only what every session needs and nothing Copland decides by itself.
4. **A tool's description.** What the tool does, returns and refuses.

The test for a paragraph in 3 or 4: what would an agent get wrong if it never read it? If Copland already decides it, delete it. If it matters only at one moment, it belongs to that moment's response.

## The core

`INSTRUCTIONS` (sent with `initialize`): what Copland is, that you act as whoever connected, call the guide once, keys and dates and how people are named, the trust order, comments (where questions go, two or three lines, handoffs reach no inbox) and how to answer a message. Each is said here and nowhere else in the core.

The guide: who you are (person or agent, grants, who can give you work, your run), your job when the agent has a description, then **Working here**: the stage categories, claiming (and that the claim brings the rules on a board with code), release and move back to todo, done means delivered, move your own tasks and let parents follow, ask with an @mention and block, break work down as child tasks, findings for other work go on that work, board notes and docs. Then each board from live data (role, members, labels, code, stages with their categories, notes, docs) and a few example calls.

`checks/mcp.check.ts` holds the instructions and the guide's fixed text to a size budget, checks the judgment rules are there, and fails if a removed section comes back.

## Delivered with the moment

| Rule | Where |
| --- | --- |
| How code work is done and finished: branch naming, base, tests, overlap, the finishing order, the merge lock, the pre-merge check, PR or fast-forward, review_first, screenshots, when it won't land, a supervised run's turn | the claim's `work.rules`, by role (`src/worker/work.ts`) |
| A lane: its tasks in order, one branch, one PR with `Fixes` for each, the merge commit, planning with `publish_plan` when it has none | `work.rules` for role `lane` and `lane_task` |
| Leading: plan an epic as stories by files, one assignee each, depends_on, never review_first on a child, what a child must know goes in its brief | `work.rules` for role `lead`, and the daemon's lead prompt |
| Handoffs: the marker, the four parts, when to hand off mid-lane | `work.rules` for a lane; the box-off news (`handoffText`) for any run |
| What to do while holding or queued for the merge lock | `merge_lock`'s `next` (`src/domain/mergeLock.ts`) |
| New comments on the tasks a run holds, and what to do about them | the heartbeat hook's news (`newsText`) |
| The box was turned off: stop, push, hand off | the heartbeat hook's news (`handoffText`) |
| main moved under an open PR | Copland's drift notice on the task |
| A dependency closed, the task can start | the `unblocked` inbox item |
| The run's task, its brief, what woke it | the daemon's prompt (`daemon/core/src/runner.rs`) |

## Enforced, so never said

| Rule | Where it is enforced |
| --- | --- |
| Parents follow their children (to active, done, backlog, back to todo) | `src/domain/tasks.ts`, reported as `also_moved` |
| One live claim per task, leases (10 minutes supervised, 15 interactive), claims ending on block, close or unassignment | `src/worker/routes/runs.ts`, `src/domain/runs.ts` |
| A story's tasks belong to the run holding the story | `claim_task`'s `lane` refusal |
| A task waits for what it depends on; a lane may take a task whose siblings are pushed on its branch | `claim_task`'s `waiting` refusal |
| A dead supervised run puts its tasks back in todo; the third in a row blocks | `postRunFinish` and the lease sweep |
| An agent's task left active with nobody on it goes back to todo on the hour | the stranded sweep |
| A run whose runtime ends with its task active is failed | the daemon |
| Only a person sets review_first | `create_task` and `update_task` refuse it from an agent |
| An agent is never more than its owner, never manages boards, invites or tokens | `requireBoard`, `requirePerson` (see `docs/AGENT-IDENTITIES.md`) |
| An agent's create_task names a board | `newTaskBoard` |
| Unknown or mistyped arguments | `checkArgs` refuses them |
| Which inbox items a supervised run handles | the daemon routes them: a task run gets its task's, messages get a run of their own |
| Who may message whom | `src/domain/messages.ts` |
| A PR merged into main closes the tasks it names | the GitHub webhook (`docs/GITHUB.md`) |

## Adding a rule

Put it as high in the first list as it will go. A fix for an agent mistake goes into code or into the response where the mistake happens first; text every agent reads grows only when neither can carry it, and then preferably by replacing a rule rather than adding one.
