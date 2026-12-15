# TODO

Live at https://copland.berkerz.dev (berker-z's personal Cloudflare account,
repo `berker-z/copland`, public). A push to main deploys
(`.github/workflows/deploy.yml`, which runs `npm run deploy`: check, build,
remote migrations, Worker). By hand: `npm run deploy`.

## Next session

### Orchestration hardening (COPL-284)

From an external review of `ec897c9`; stories 4 and 5 are parked in the
board doc "orchestration hardening, later".

- [x] A run's start reads its box's switch in its own insert (COPL-288,
      part of COPL-285): a box switched off while a start is on its way
      refuses it as `host_off`, and a run admitted first is in the switch's
      handoff ask. `checks/boxSwitch.check.ts` interleaves the two.
- [x] A lane is one run either way round, checked at the write (COPL-289):
      a story is refused as `lane` while another run holds one of its
      tasks, and a new parent or level that would split a lane is refused
      too. `checks/lanes.check.ts` interleaves claims both ways.
- [x] A run's secret lets go only of its own run's things (COPL-290): its
      task and message claims, its merge-lock place, and its run (read,
      steps, finish). The principal's token and the app still step in.
- [x] Why an open task waits, decided once (COPL-291): a disposition
      (`src/domain/eligibility.ts`, in SQL in `src/worker/repo/eligibility.ts`)
      tells ready work from running, lane, rollup, review, merge and
      abandoned work. `GET /api/tasks/ready` reads it; claim admission keeps
      its own checks. `checks/eligibility.check.ts` holds SQL and rule to
      each other over every combination.
- [x] The stranded sweep keeps deliberate waits (COPL-292): it moves only
      abandoned work by that rule, so review_first work with an open PR, a
      story held for review, a lane's pushed tasks and a queued merge stay;
      a stale merge place no longer blocks recovery; the move is guarded
      (`patchTask`'s `guard`) against a claim or a close after it looked.
- [x] A queued merge comes back by itself (COPL-293): a lane queued for the
      merge lock ends its job, no slot held; the cron tidies every line,
      places of closed, deleted or reassigned tasks included, and a turn
      that has come is offered by `GET /api/tasks/ready` with `resume`, to
      whichever box is on. `checks/mergeResume.check.ts`, and the daemon's
      park-and-resume tests, a restart among them.
- [x] A failed run's work is retried with nothing new (COPL-294): the wake
      guard remembered the task as Copland's put-back left it, so it looked
      unchanged and never ran again. Ready work is Copland's word now: a
      failed or interrupted run's task is retried while ready, after a
      doubling wait (1 to 30 minutes); the ready list pages (`after`), up to
      four pages a poll. Reproduced first in the daemon's tests.
- [x] Work coming back to a box reconciles its kept worktree (COPL-295):
      clean and only behind its branch as pushed, it is fast-forwarded;
      ahead is kept; diverged or dirty is left as it was and the prompt says
      how to bring them together, never by reset or force-push. Tested on
      real temporary remotes with two boxes.
- [x] The merge queue's writes say the state they are for (COPL-296): a
      tidy never deletes a hold taken since its read, a turn comes only to
      the task still first, a take never jumps a task that joined meanwhile,
      and a run's end lets go only of its own run's holds.
      `checks/mergeRaces.check.ts` interleaves each.
- [x] A pre-merge check (COPL-297): `merge_lock { action: check, main }`
      (`GET /api/tasks/:id/merge-check`) verifies the run still holds the
      task and a valid hold, that review_first is off, and that GitHub's
      main is where the run checked it. The claim's rules have it as the
      last step before the merge. Advisory: nothing stops a merge made without it.

### Which box runs each agent (COPL-262)

Daemons are too eager to leave running, so the switch moves from each
machine's config into Copland: every box an agent reports is off until its
owner turns it on, one on per agent, and a box that is off is held. Once all
of it is in, the daemon runs as an always-on service on every machine.

- [x] The switch on the server (COPL-263, migration 0046,
      `PUT /api/agents/:id/hosts/:hostname`, MCP `switch_box`): every box
      starts off, existing ones included, turning one on turns the agent's
      others off, and `POST /api/runs` refuses an agent's run from a box
      that is off, or one that names none, as `host_off`. The agent reads
      its switch on `GET /api/me` (its daemon's `x-copland-host`) and on its
      host report's answer.
- [x] Turning a box off asks its running session to hand off, and stops it
      after 15 minutes (COPL-264, migration 0047): the heartbeat's news
      carries Copland's ask once, and past the deadline `GET /api/runs/:id`
      says `stop`.
- [x] The daemon is held while its box is off, and stops a run when told
      (COPL-265): it reads its switch on `GET /api/me` at start and when its
      socket hears `agents`, says "off in Copland", takes `host_off` as no
      strike, starts no fresh session after a handoff on a box gone off, and
      stops a run its keepalive reads `stop` on, as interrupted.
- [x] A task picked up on another box continues from the pushed branch and
      the handoff (COPL-266): a lane or coding task with no worktree on this
      box makes one on its branch as pushed, and its prompt quotes its newest
      handoff and says only pushed work carried over.
- [x] The rollout's docs (COPL-268): README, daemon/README.md and
      docs/DESIGN.md say boxes are off until turned on in Copland, so the
      daemon runs as an always-on service everywhere.
- [ ] `services.copland` on nixos, laptop and wired in the dotfiles, now
      without `autostart` and `tray.autostart` (COPL-282 starts both by
      itself, and those options only warn), and a box release with
      COPL-265, COPL-266 and COPL-282 in it (berker-z's to make and tag).
- [x] The daemon always runs as a service, the tray starts with the session,
      and the box is the only launcher entry (COPL-282): installing the
      service enables it at login (launchd: `RunAtLoad`) and writes the
      tray's autostart entry; `--setup` no longer asks about either;
      `--autostart` is accepted and does nothing; the module's daemon is
      wanted by `default.target` and its tray, on by default, by
      `graphical-session.target`, with `autostart` and `tray.autostart`
      deprecated to a warning; `copland-daemon.desktop` and
      `copland-tray.desktop` are gone from the package and the tarball. The
      daemon no longer goes with its tray (COPL-225 undone), and Quit tray
      closes only the tray. The tray and the box (`t` on its agents screen)
      flip the agent's switch for this machine with the owner's write token
      (`core/src/host_switch.rs`).
- [ ] COPL-282 is tested as units and with `nix flake check`'s module
      check. Not yet: a fresh login on a workstation with the daemon and
      the tray up with no clicks, the tray's switch clicked in a real bar
      and seen to flip the box under /wired and the reverse, `t` in the
      box's window (no GPU in the run's sandbox), and CI's install flow
      against a real systemd user manager.
- [x] The switches on /wired, under the power lines (COPL-267): each
      agent's boxes, live or greyed with when they were last seen, their
      runtimes and an `[on ]`/`[off]` switch; one that would send a run home
      asks first, saying it hands off and is stopped within 15 minutes.

### What a run is doing, live (COPL-277)

- [x] The server keeps a run's steps (COPL-278, migration 0051):
      `POST /api/runs/:id/steps` takes steps ({ tool, target, at }, never
      output or contents) and live usage from the run's launcher, or from a
      hook through the MCP's `heartbeat`; the run keeps its last 20 and its
      current step. `GET /api/runs/:id` and `/api/wired` carry the step,
      stuck and the cost so far, `GET /api/tasks/:id/run` the 20 steps for
      the run's owner; /wired's status strip and the task modal show them;
      the MCP's whoami and get_task too (checks/steps.check.ts).
- [x] The daemon streams the runtime's output (COPL-279,
      `daemon/core/src/stream.rs`): Claude Code with `stream-json --verbose`,
      Codex with `exec --json`; the run log is written as it goes, a line a
      step, and each step goes to Copland with the tokens so far. The box
      and the tray put the current step on the agent's line, and
      `copland-daemon tail <task or run>` follows a run's log.
- [x] /wired's doing lines carry each live run's now when they fit (COPL-280:
      box, elapsed, step and how long ago, cost), and the task modal's run
      section its elapsed time and step count.
- [x] Existing `daemon.toml` files keep `--output-format json` until set up
      again or edited, and show no steps till then: their runs say so when
      they start (`POST /api/runs { steps: false }`, migration 0053), show
      "steps not reported" rather than possibly stuck, and `--check` and the
      box's setup warn with the fix (COPL-312). Claude Code says no cost
      until a run ends, so /wired shows its tokens so far instead.

### Desk (proof of concept, COPL-246)

A chat in the app, backed by a small model, that reads boards and steers
agents. It ends in a keep-or-drop call (COPL-248), so it is built to be
removable: its agent and its tables come out with one migration, and the
`Desk` object with a `deleted_classes` migration in `wrangler.jsonc`.

- [x] Every person has a `/desk` agent, made on first use (COPL-252,
      `src/worker/repo/desk.ts`).
- [x] A Desk Durable Object per person on Pi Durable, with the MCP's tools
      (COPL-253, `src/worker/desk.ts`). Tried against `vite` dev with the
      real model: a question, one `list_boards`, an answer.
- [x] The /desk pane (COPL-254, `src/features/desk/`), off by default.
      Seen at 1600px and 390px in headless Chrome against `vite` dev; not
      on a real phone yet, and the on-screen keyboard is untried.
- [x] Desk proposes new cards and Approve creates them (COPL-255,
      `propose_cards` in `src/worker/desk.ts`). Tried with the real model:
      approved (two cards made under LNCH-1, history "via Desk") and
      rejected (it said so and stopped).
- [ ] Approved cards say "created by @owner/desk"; that the owner approved
      them is only in the chat. A crash halfway through creating them
      leaves the ones made so far, and the call is not retried.
- [ ] A proposal changes only by replying to Desk; no editing a card by hand before approving.
- [x] News in the chat (COPL-256): replies, mentions, and on tasks Desk
      touched, others' moves, edits, comments and finished runs, passed on
      by the Desk agent's hub. Tried on `vite` dev with a test agent:
      reply, claim, comment and finished run each showed up as they
      happened. Since COPL-281 news is what its inbox holds besides its
      owner's requests: replies, others' mentions, comments on cards it is
      part of. Moves and finished runs on cards it touched no longer show.
- [x] Desk wakes only on its inbox and works through every unread item
      (COPL-281): the hub passes on only events that touched the agent's
      inbox, and each wake (and each app open) reads all unread items,
      oldest first, so mentions from before Desk was set up get done.
      Pinned in `checks/desk.check.ts`; not yet tried against the real
      model.
- [x] Desk is on for everyone and acts on its owner's @mentions (COPL-256,
      after "tagged desk on two cards and nothing happened"): it was made,
      and put on boards, only when the pane opened, and mentions were only
      news. Now the app opening turns it on (`deskOn`), it is on every board
      its owner is on (put back if taken off), the pane is on by default, and
      an owner's mention or message is a turn for the model, marked read,
      answered on the card. Pinned in `checks/desk.check.ts`; not yet tried
      against the real model
- [x] Desk reads its owner's calendar (COPL-257): `calendar:read` is
      always on for it, `list_events` is one of its tools, called when asked
      about their time. Read only; writing events stays out. Pinned in
      `checks/desk.check.ts`; not yet tried against the real model
- [ ] Whether the news in the prompt helps the model is untested: asked
      "any word from scout?", it read its inbox instead.
- [ ] Not tried deployed: the Worker bundle grows to about 850 KB gzipped
      with the Pi packages, under the Free plan's 3 MB, and the `AI`
      binding and the new `v2` Durable Object migration need a deploy.
- [ ] Desk's transcript only grows. "New chat" (a Pi reset) starts a fresh
      context; nothing compacts or trims old ones, by choice: the pane's
      header shows how full it is (`12k / 128k`, yellow past half,
      COPL-258) and the person decides.
- [ ] Nothing merged yet: the branches `copl-252-…` onwards are stacked.

### Phones and small screens

Built and checked at 390px in a desktop browser, which is not a touchscreen:
the touch-only parts (tap sizes, 16px inputs, long press, read-only Gantt)
have only been exercised with synthetic events. The rules are in
docs/DESIGN.md under Touch.

- [ ] Try it on a real phone: `npm run dev -- --host` and the LAN address,
      or the live site after a deploy. Long-press a card, swipe the board,
      open the task sheet with the keyboard up.
- [ ] Install it to the home screen (Android: install app; iOS: share › add
      to home screen) and check sign-in survives the trip to Google and back
      in standalone mode. iOS has been known to open the OAuth page in a
      separate browser and keep the cookie there.
- [ ] Reorder within a stage on touch (the move sheet only changes stage).

### Still unverified on the live site

- [ ] Calendar events: create, edit, delete an event from the agenda against a
      real Google calendar (the flow works locally and accounts connect).
- [ ] Connect Claude over MCP (settings › access, or as an agent) and try
      "what's on my plate?" and "what's on my calendar this week?".
- [ ] A background tab is quiet (COPL-132): `wrangler tail` with a tab in
      the background for five minutes shows nothing from it but its socket
      closing once, and bringing it back one round of refetches.

### Small things noticed

- [ ] Bring gnaw into Copland (`~/Projects/taskblob`; the product is gnaw,
      the folder stays taskblob). gnaw is a jar of physics creatures, one per
      task: they grow while they wait, sleep until their deadline, squirm once
      it passes, float away when set free, and a big one pops into small ones
      when split. Its task model already maps onto Copland's: deadline to
      `dueDate`, set free to a done stage, split to subtasks (`parentId`).
      The likely shape is a `/jar` pane, or a "jar" view next to kanban/list/
      gantt, that draws a board's tasks (the inbox first) as creatures, reads
      and writes through Copland's task routes, and drops gnaw's own auth
      (better-auth) and D1 sync. It is phone-shaped already, and the phone
      groundwork (sheets, long press, touch sizing) is in. Read its docs/HANDOFF.md and docs/ROADMAP.md first.
- [ ] Old test data in the local dev database (LNCH board and such); harmless.
- [ ] Widgets (COPL-29) not yet seen in a browser: the /boards line for
      someone with only an inbox, the phone `⋯` menu with the moon on, and
      the inbox bell on a real phone.
- [ ] The dashboard map (COPL-30) was driven with synthetic pointer events
      in desktop Chrome and a 390px iframe, not with a real finger: drag a
      pane by its grip on a phone, and check the page still scrolls when a
      finger lands on a block elsewhere. A layout saved under COPL-29 keeps
      its three columns, so an empty third one now shows as a gap until
      the column count is set to 2.
- [ ] /wired (COPL-54) was checked in desktop Chrome, headless Chrome and
      a 390px iframe, with tasks moved by curl. Not yet on a real phone, and
      not with the daemon driving it. A claim that lapses sends no live
      update, so the pane only notices on its one-minute poll.
- [ ] Board notes and docs (COPL-27) were tested through the API and `/mcp`,
      not in a browser: open the book icon on a board, write notes, drop a
      .md and a PDF, open both, describe one, delete one, and look at it as
      a viewer.
- [ ] Runs and claims (COPL-7, COPL-8) were tested through the API and `/mcp`;
      in the browser only the card marker and the history line were looked
      at. The runs list on an agent's settings page hasn't been seen.
- [ ] Interactive runs (COPL-69) were tested through the API and `/mcp`
      with plain node calls, and the card marker and the runs list looked at
      in Chrome. The Claude Code hook in `.claude/settings.json` has not run
      for real: after deploying, reload Claude Code in this repo and check
      that a claim from a chat session stays live across twenty minutes of
      non-Copland tool use, that the hook adds nothing to the conversation,
      and how much latency the synchronous round trip adds per tool use.
- [ ] Device login (COPL-47) was tested with curl and a node script
      against the dev server, and once end to end with `copland-box --setup`
      against the dev server, approved on `/device` in Chrome, through to
      the live view. Not yet the sign-in detour (localhost is always the dev
      user): open a `/device?code=` link signed out on the live site and
      check it comes back with the code.
- [ ] Messaging from the box (COPL-109): the server half was run with curl
      against the dev server (the write ask, its refusals, approve, poll with
      `scope: "write"`, sending and marking read with it, the read-only token
      refused on both) and the `/device` page in headless Chrome; the box
      half is tested as units (the config, the write token's file and key,
      the bell's message rows, the compose line). Not yet in the window: press
      `m` on an agent, approve the write token on `/device`, send a message,
      see the agent's reply in the bell and mark it read, then revoke the
      token in settings and check the next `m` asks again.
- [ ] Paste (ctrl+v) in setup's address field was only tested as editing
      logic, not against a real Wayland clipboard.
- [ ] Codex's coding sandbox (COPL-143) was run for real on Linux: `codex
      exec` with the box's template and the daemon's policy reached the MCP,
      committed in a scratch worktree, read GitHub and was refused outside.
      Not yet: a whole daemon run on a Copland task through to a merged PR
      (a real `git push` and `gh pr create` through Codex's proxy), and
      anything on a real Mac, where only CI's `codex sandbox` tests run.
      Codex's hosts are fixed (`sandbox/codex.rs`): a board whose remote
      isn't GitHub, or a build that needs another registry, can't reach it
      from a Codex run; an agent setting for more hosts would.
- [ ] The box's bell and menu (COPL-64, COPL-65) were tested end to end on
      Hyprland with mako against a dev server: notifications, their click,
      every panel, compact, stopping a run and signing out. Not yet: another
      notification server (dunst, GNOME, KDE) and its handling of the default
      action, compact on a compositor other than Hyprland, the autostart
      entry actually starting the box at a real login, and macOS, which sends
      no notifications yet (`box/src/notify.rs`).
- [ ] The box as a client of the daemon (COPL-204) is tested as units and
      through `Watcher`'s own socket tests; its window wasn't opened (the
      run's sandbox has no GPU). Not yet: the box drawing a running
      `copland-daemon`, "isn't running" until one starts and then picking it
      up, ■ and the agents screen's save going through the socket, and
      closing the box with a run going, which should leave the run alone.
- [ ] Starting the daemon from the box (COPL-205) is tested as units (the
      offer's panels and keys, the 0.4.x answer kept, stopping a daemon that
      holds the config); its window wasn't opened either (no GPU in the run's
      sandbox). Not yet: `i`, `s` and `r` against a real systemd user manager,
      setup ending in an installed and started service (and a restart over
      an installed one), the 0.4.x note on a config with no service, signing
      out stopping the service and setup starting it again, and any of it on
      macOS's launchd.
- [ ] Opening the box from the tray (COPL-201, now "Open Copland") is
      tested as units (the menu entry, starting a box detached and saying
      when it exits at once) and the release tarball was packed locally.
      Not yet: clicking it in a real bar's tray. The tray's own Quit Copland
      and the daemon going with its tray (COPL-224, COPL-225) are gone with
      COPL-282.
- [ ] What runs cost (COPL-71) was checked against the routes in
      `checks/usage.check.ts`, the parser against a real `claude -p
      --output-format json` result, and a fake runtime through the runner;
      no daemon run has reported one to a deployed Copland yet. Codex runs
      send no usage (it reports it only in `codex exec --json`'s events),
      and the daemon no longer sets `resumed` (COPL-190). A run
      the daemon stops (its review_first PR open five minutes, COPL-193, the
      ceiling, a stop from the box) never prints its result, so it reports
      nothing either.
- [ ] A runtime that calls `finish_run` completed itself, with its task still
      active, isn't caught by the daemon's check for unfinished runs
      (COPL-147): a finished run can't be finished again as failed, so the
      task stays in doing with nobody on it. The prompt and the claim's
      rules tell it not to; catching it would take Copland refusing such a finish, or
      putting the task back itself.
- [ ] Boards from before migration 0012 got a backlog stage but no blocked
      one, so agents there can only comment when they need an answer. Add a
      blocked stage by hand in board settings where agents work.

## Later

- [ ] The daemon (COPL-9) beyond headless: the GPUI window on the same
      loop (COPL-33) is `copland-box`, drawing all four poles from
      `/api/wired` with your own token (`owner_token_file`) and packaged in
      the repo's `flake.nix`. Release builds (COPL-56) come from
      `.github/workflows/box-release.yml` on a `box-v*` tag: Linux x86_64
      and aarch64 tarballs and the Nix package pushed to Cachix. No macOS
      app since 0.6.0: GitHub never gave its `macos-15` job a runner on
      `box-v0.6.0`, and that held back the whole release. Not yet run on GitHub; the cache, its
      secret and its key in `flake.nix` are still to set up, and the Mac
      build has never run on a Mac (its coding sandbox, Seatbelt, is
      was checked by CI on macos-14 until that image was retired, and is now
      tested nowhere, COPL-140). Codex is the second runtime and has a sandbox of its own (COPL-143). Still to do:
      backoff for a runtime that keeps failing. Known gaps are in
      daemon/README.md.
- [ ] Data export: everything a person has, as one download from settings.
- [ ] Mail (v0.2): IMAP/JMAP first, narrow read-only grants for agents.
- [ ] Code work (COPL-72): repos on boards are done (docs/GITHUB.md). Coding runs
      in a sandboxed worktree per task, dependencies before claims and review
      first are done (COPL-74). The daemon also pulls ready work
      (COPL-86). Leads plan epics and stories into tasks
      (COPL-87). Drift between parallel work is
      measured and gates merges (COPL-75). A run that dies puts its task back
      in todo, or blocked after three in a row (COPL-97), from the finish or
      the Worker's five-minute cron. A conflict
      the agent can't resolve becomes a sibling integration task (COPL-98).
      Still to do (epic COPL-96): showing
      overlaps between tasks still being worked on, before any PR exists, so
      a lead can sequence them (COPL-99; the Worker stores each task's
      changed files, COPL-102; summaries, a route and the MCP's
      `overlap` read which open tasks share them, COPL-104; the daemon
      reports them, COPL-103; the card and task modal show it, COPL-105).
      The box (`daemon/box`) doesn't show overlap yet: a marker on its task
      rows would read the same `overlap` summary field. The cron, its housekeeping and the put-back have run
      against the dev server only (`/cdn-cgi/handler/scheduled`); the installed
      box 0.2.0 still finishes runs as plain cancelled on shutdown, which now
      parks their tasks in backlog, until a box release sends `interrupted`.
- [ ] Invite a friend for real and share a board; watch live updates between two people
- [ ] A time zone setting, so "today" and "overdue" in the MCP stop meaning UTC
- [ ] More MCP tools from the `not yet` entries in `src/worker/mcpCoverage.ts`
      (attaching links, history, creating boards, calendar writes)
- [ ] Portfolio at the root of berkerz.dev
- [ ] Open source it (the repo is public now): a "Deploy to Cloudflare" button if it
      can provision D1, R2 and the Durable Object, and a README pass for people
      who are not me

## Done

- Backbone: one Worker, D1, per-user live hubs, Google sign-in, invites, `SIGNUP` modes
- Personal settings, encrypted vault for API keys, themes, the statusline
- Every nord-dash pane: calendar and agenda (several Google accounts, ICS
  links), tasks, markets (coins and CoinGecko extras from settings), notepad
  with autosave and live sync, weather with city search
- Tracker: boards shared with roles, inbox per user, kanban with drag and
  drop, list and Gantt views, new-task form (start today, +1d/+3d/+1w),
  quick add, labels, comments, history, editable stages and board keys,
  planning (levels, parents, dependencies) on every board, attachments
  (images, files, links) checked per board, board notes and docs that the
  MCP guide lists for agents (COPL-27)
- Images on comments (COPL-117, COPL-118): `POST /api/tasks/:id/comments`
  takes `attachments: [key]`, the thread shows them as thumbnails that open
  full size, the comment box takes them by paste, drop or picker, and
  `get_task` shows them
- Quiet threads (COPL-275): the guide and `INSTRUCTIONS` keep comments to
  people to two or three lines, what they need first. A handoff (first
  line `## Handoff`) reaches no inbox, mentions included; Copland's drift
  notice (comments `kind = 'drift'`, migration 0050) reaches only the
  task's agent assignees and shows as copland's. The thread folds both to
  one line ("handoff from run 8f31"), and `get_task` marks them by `kind`
- Agents attach screenshots (COPL-119): `comment_on_task` takes
  `images: [{ name, data }]`, PNG or JPEG as base64, sniffed from the bytes,
  5 MB each, and uploads them in-process before posting
- Message claims, the server half (COPL-124, for COPL-123): a run claims
  the messages it takes, `POST` and `DELETE /api/messages/:id/claim`, on
  the task claims' lease in `message_claims` (migration 0028). One live
  claim per message, only the recipient's, another run's refused (409
  `claimed`), renewed by the run's calls, released by finishing, the sweep,
  a release, or marking the message read or dismissing it; a read message
  is refused (409 `read`). Inbox message items carry `claim`. MCP:
  `claim_message`, `release_message`, and `inbox` shows `claimed_by` and
  `run`. `daemon/core/src/api.rs` has the calls and fields
  (checks/messageClaims.check.ts)
- Message runs, the daemon half (COPL-127, for COPL-123): every message,
  about a task or not, goes to a message run, which claims each before it
  launches and leaves out any another run claimed first; a batch left
  empty launches nothing. Task runs handle only their own task's comments
  and mentions, and their prompts say so instead of "check your inbox".
  The message prompt names the task a message is about and reads "on
  <name>" as one of the agent's boards. Tested live with two daemons on one
  agent token and four messages: each was in exactly one run
- Access checks count nothing (COPL-133, for COPL-131): `requireBoard` and
  `boardsFor` read only membership and role (`BoardAccess`); the member and
  open task counts are `GET /api/boards`'s alone (`boardSummariesFor`), and
  `GET /api/boards/:id`'s `board` no longer carries them. The open count
  reads a partial index of open tasks (`tasks_open`, migration 0029). Rows
  read locally: `/api/inbox` 770 to 19, `/api/wired` 771 to 20, a board
  route's access check about 125 to 1 (checks/access.check.ts)
- When Copland is down (COPL-148, for COPL-130): a D1 failure (its free
  quota running out, as on 2026-10-04) answers 503 `storage_unavailable`
  instead of a bare 500 (`storageFailure` in `src/worker/http.ts`). The
  daemon starts and claims nothing while polls get no answer or a 502-504,
  says "Copland unavailable since 23:20 UTC" once in the log and on the
  box's agent line, and leaves running runtimes alone. A run's finish and
  its last files report are retried with backoff for up to a day. A finish
  that lands after the cron ended the run as stale replaces the sweep's
  failed (`runs.swept_at`, migration 0032), so a run cut off by the outage
  costs its task no strike (checks/outage.check.ts)
- Rows-read budgets (COPL-149, for COPL-131): `npm run check:reads`, in CI,
  runs the routes clients refetch on a local D1 with a long-history seed
  and one with twice the history, and fails a route over its budget in
  `checks/reads.budgets.ts`, or a flat one that grows with history. Set at
  main's numbers: `/api/boards/:id` (12174 rows), `/api/wired` (1051) and
  `/api/tasks/mine` (5731) still read whole histories; the rest of
  COPL-131 lowers them and marks them flat (checks/reads.check.ts)
- `/api/wired` reads open work only (COPL-152, for COPL-131): it gathers
  the open tasks on your boards (`tasks_open`) and those finished inside
  its 24-hour window (`tasks_completed`, migration 0033) first, then joins
  their assignees, so it no longer reads your agents' whole history. Rows
  read on the reads check's seeds: 551 and 1051 to 139 on both; its budget
  is 139 and flat
- The board read is bounded (COPL-150, for COPL-131): `GET /api/boards/:id`
  has the open tasks, those closed in the last 14 days (the window the
  board already showed) and the tasks those name as parent or depend on;
  `GET /api/boards/:id/closed` pages back through the rest, newest first,
  100 at a time, behind the filter bar's `show older` (and the MCP's
  `include_closed`, closed `list_tasks`, and any old task by key). What
  hangs off the tasks is one grouped query each over their ids, and a
  parent's progress (and child count, which the daemon reads) is counted in
  SQL over its whole subtree. Rows read on the check's seed: 12174 to 739,
  flat; a page of older tasks 2914. The seed's `×2` now means twice as
  long a history at the same pace, not twice the pace. The /tasks pane's
  done fold is the last 14 days
- Live events say which board and tasks changed (COPL-151, for COPL-131):
  a board event carries the board, its version after the write
  (`boards.version`, migration 0034, bumped in the write's batch), the
  tasks whose rows changed and who is on them. A tab one version behind
  refetches just those tasks and patches them in (`src/lib/boardPatch.ts`);
  anything else reads that one board whole. The boards list refetches only
  on `boards`, which the Worker sends on writes that can change its counts.
  The box skips `/api/wired` for a change to tasks none of its agents is
  on. A GitHub delivery that touches no task sends nothing. A parent's
  progress comes with its read (`GET /api/tasks/:id`), and a write that can
  move it names every task above. One task edit costs a listening tab 24
  rows, where it read the board and the boards list (778 on the reads
  check's seed, 12213 before COPL-150); pinned by
  checks/boardEvents.check.ts and the reads check's `live:` row
- A burst of live events costs a tab or box a read per board every few
  seconds, not one per event (COPL-209, for COPL-206): each board, what
  reads across boards and every other topic are a lane that acts at most
  once every 5 s, trailing (`src/lib/liveWindow.ts`, `READ_EVERY_MS`), and
  a reconnect's catch-up goes through the same lanes and only reads what's
  on screen. The box reads at most every `SPACING` (5 s, `box/src/feed.rs`
  `read_at`), a socket dropping included. Pinned by checks/live.check.ts
  and the reads check's `live: a burst of edits, heard` (33 rows for ten
  edits) and `live: a reconnect` (776, 65 since COPL-210) rows
- A task opened from the inbox or /wired loads that task, not its board
  (COPL-153, for COPL-131): when the tab doesn't hold the board already,
  the modal reads the task, the board's shell (`GET /api/boards/:id/shell`:
  stages, labels, members, repos and your role, no tasks) and the tasks it
  names (its parent and what it waits on), and reads the board only when
  it goes into edit, whose parent and dependency pickers list the board's
  tasks (`useTaskView` in `src/lib/queries.ts`). A live event naming one
  of those tasks refetches just it. 107 rows on the reads check's seed
  (its `inbox:` row), where it read the board (739)
- Progress and spent are kept, not counted on every read (COPL-208, for
  COPL-131): `task_rollup` (migration 0038) holds each task's child count,
  leaves done out of those not cancelled, and what the runs on it and its
  subtree cost, and SQLite triggers keep it on every write that moves them
  (a task added, deleted, reparented, moved, its level changed, a run's
  usage reported or forgotten, a stage's category changed), whichever route
  makes it. `progressFor` reads one row per parent through the
  `task_rollup_parents` index, so a leaf costs nothing. It had been the
  largest share of reads after the board query (611k + 480k rows on
  2026-10-27). On the reads check's seed the board read is 737 (806), a
  task opened from the inbox 64 (136); checks/progress.check.ts holds the
  stored rows to `progress()` and the runs after a few hundred random writes
- A changed-files report tells only that overlap moved (COPL-207, for
  COPL-206): its event names no task and bumps no version
  (`BoardChange.overlap`), so the box skips it and a tab holding the board
  reads the board's overlap (`GET /api/boards/:id/overlap`, 13 rows on the
  reads check's seed) instead of the board (806). A task closing or
  reopening on a board with code patches in and reads the overlap the same
  way. A run claiming again a task it holds only renews it: no event, no
  version, nobody told. Heartbeats and unchanged reports already told
  nobody (checks/boardEvents.check.ts, the reads check's `live:` rows)
- The daemon stops reading a whole board (COPL-212, for COPL-206): a run's
  repos and stage categories come from the board's shell (29 rows on the
  reads check's seed), whether a task has children from its own read's
  progress, a chain's last task from the tasks it depends on, and what
  waits on a closed task's worktree from `GET /api/tasks/:id/dependents`
  (the open tasks depending on it, 35 rows, flat). Each read was
  `GET /api/boards/:id` (806 rows there, ~1,700 on the real board), at
  every run's start, every runtime exit, every closed task the sweep found
  and every board at start. An older server without the dependents route
  makes a closed task's worktree go, and the chain's next task start cold
- A tab that falls behind on a board reads what changed since its version
  (COPL-210, for COPL-206): each version's change goes into the board's
  change log (`board_changes`, migration 0039: the tasks its event named,
  or NULL for more than tasks) as the event goes out, and
  `GET /api/boards/:id/changes?since=` answers the tasks named since, read
  as the board read has them (a parent with its progress), and those gone,
  or "whole" when the log can't say (a version with no row, a change to
  stages, labels, members or docs, more than 500 versions or 100 tasks
  back). A missed or crossed version, more than ten tasks, an event without
  a version, a hidden tab shown again and a reconnect ask it and patch the
  answer in, where they read the board whole. A change of more than tasks
  gets a version of its own when it is recorded, so a tab reads it whole
  without asking first. A delete now bumps the version and names the task,
  the children it unparents, the tasks that waited on it and everything
  above it, so it patches too. 26 rows on the reads check's seed for one
  missed edit; a reconnect 65 (776). Pinned by checks/boardEvents.check.ts
- The box re-reads only the wired tasks that changed (COPL-211, for
  COPL-206): a board event that names its tasks makes the box read
  `GET /api/wired?tasks=` for those of them it shows (all of them when one
  of your agents is on them), at most 50, and sort them onto its last whole
  read itself (`merge` in `daemon/box/src/feed.rs`), by the stage and rank
  each task now carries. It reads the whole for an event that names none,
  for your boards, agents or people, on the clock, after a run here, when
  the narrow read fails, and while done is past its limit and a task it
  didn't show turns up or a done one leaves. One edit heard costs 17 rows
  on the reads check's seed (`box: one task edit, heard`), where it read
  the whole, 141. The whole read got cheaper too: the boards' stages once
  instead of a stage and board row per task, backlog never read, and a
  task's own row only under one of your agents. 141 to 139 on the seed,
  and the tasks read from 593 rows to 343 on the real data, where 54 of
  the 86 tasks it read were done in the window. The web pane still reads
  it whole, only while it's on screen
- Comments reach the run working on the task (COPL-139, for COPL-130):
  `POST /api/runs/current/news` tells a run, once each, the unread comments
  and mentions on the tasks it has claimed since it started
  (`runs.heard_until`, migration 0031). The MCP's `heartbeat`, given the
  Claude Code hook's event, returns them as the hook's
  `additionalContext`, so they arrive at the run's next step; the box's
  setup puts that hook in both Claude Code commands. The guide has every run
  read the task again before it integrates or moves it to done, and the
  task modal tells a commenter when the run will see the comment
  (checks/runNews.check.ts)
- MCP server with OAuth and personal tokens, its tools, a coverage check
- Deployed at copland.berkerz.dev with a published Google consent screen,
  privacy and terms pages, the pole mark and favicon
- Phones: full-screen sheets and bottom sheets, a statusline menu, the
  dashboard in one column with agenda and tasks first, collapsible panes, a
  swipeable kanban with stage chips, long-press "move to…", a read-only
  Gantt on touch, 40px tap targets and 16px inputs on touch, and a manifest
  so it installs like an app
- Admins live in the database: the first account on a fresh instance is the
  admin, admins promote, demote and disable people in settings, the last one
  can't step down, and `npm run admin` is the way back in. `ADMIN_EMAILS` is
  gone, and with it the owner's email from the config
- Settings as pages: a list on the left (dashboard, connections, instance), the
  open page on the right, drill-in on a phone, and panes open it at the page
  they need
- Handles instead of names: unique `@handle`s chosen in settings › profile
  (the Google name only seeds a new account's), uploaded pictures (paste,
  drop or pick, cropped square in the browser) instead of Google's photo,
  shown on assignees, comments and members. The MCP speaks handles and has
  `set_handle`
- Agents, step 1: agents are users rows owned by a person, with their own
  tokens; board access capped at the lowest of theirs, their owner's and
  editor; the owner's notes and calendar only through explicit grants
  (`mine(grant)`); only the owner gives an agent work unless they open it;
  the MCP speaks as the agent
- Agents, steps 2 and 3: settings regrouped by who (you, agents, dashboard,
  instance) with a page per agent; the OAuth consent page connects as you,
  an agent, or a new one; new tokens default to no expiry
- Whose work is whose, in one place: `GET /api/tasks/mine` (yours: assigned to
  you anywhere, plus your inbox's unassigned; and what you delegated to your
  agents). The /tasks pane shows it across boards with a delegated fold, and
  the MCP's `my_work` reads the same route; an agent's work is only its own
- Inbox and @mentions (agents, step 4): being assigned by someone else or
  mentioned in a comment lands in your inbox, person or agent. Mentions
  resolve against the board's members when written and are kept by id; `@`
  in the comment box suggests members. The /inbox pane (open, dismiss); `inbox` and
  `mark_read` on the MCP
- Participants (COPL-24): a new comment reaches a task's creator, assignees,
  commenters and mentioned, so answering in the thread is enough. Tokens'
  `agent` field is now `client` (COPL-22). Open tabs see "new version ·
  reload" after a deploy (COPL-18)
- Share dialog (COPL-26): pick people on the instance or your own agents by
  handle; editors bring their own agents; inviting by email is a link at
  the bottom; settings is its own owner-only gear
- Stage categories agents can act on (migration 0012): backlog (parked),
  todo (ready), active, blocked (waiting on a person), done, cancelled.
  Old backlog stages became todo and boards got a backlog stage in front;
  new tasks land in the first todo stage. The MCP guide tells agents to work
  from todo, leave backlog alone, and @mention plus move to blocked when they
  need input
- Widgets (COPL-29): every pane and statusline item is in a registry
  (`src/domain/widgets.ts`, components in `src/app/widgets.tsx`) and the
  `dashboard` setting says which are on and where. Markets, weather and the
  moon are opt-in in settings › widgets; the weather cannot be on without
  a place. The theme moved to settings › theme, settings and logout are
  icons, panes have real gutters, the inbox bell is back in the statusline
  on every screen (opens the inbox in a modal), and /boards always shows
  "+ new board"
- The dashboard map (COPL-30): settings › widgets is a miniature of the
  dashboard, opened from the customize button in the statusline too. One to
  three columns, chosen; drag panes within and between them, statusline
  readouts along the top, widgets in from a tray to switch on and out to
  switch off; arrow keys, Delete and a ⋯ menu do the same without dragging.
  The dashboard draws exactly the map, empty columns included, and a phone
  reads it left to right
- Board filters (COPL-35..38): a filter bar over kanban, list and Gantt,
  kept in the URL (`level`, `under`, `who`, `label`, `q`, `done=all`), so a
  filtered board is a link. Scope to a task's subtree from a picker or a
  card's `↑ KEY`; closed tasks show only from the last 14 days unless asked.
  The MCP's `list_tasks` takes `under` for a whole subtree
- A task is a link (COPL-63): `/b/BOARD?task=KEY` opens the board with
  that task's modal over it, cold, on reload or shared; the key ignores
  case and filters, and one the board lacks leaves a one-line notice.
  Opening a task adds one history entry, so Back closes it, and closing or
  switching tasks never adds more (COPL-67). The task modal
  copies the link anywhere, and over the dashboard its key goes there.
  The MCP's task summaries and inbox items carry it as `url`, and a ticket
  in the box opens it. Built from the key alone (`taskPath`), since a key
  is always its board's key and a number
- Swimlanes by epic (COPL-39): `?group=epic` ("by epic" next to the views)
  gives the kanban a lane per epic under one sticky row of stage headers;
  tasks sit in their nearest epic's lane, the rest in "no epic". Lanes fold
  (remembered per browser), filters apply inside them, and dragging a task
  straight under an epic into another lane reparents it; deeper tasks move
  with their parent. On a phone the lanes are sections inside each column.
  Rules in `src/features/board/lanes.ts`
- Parents follow their children (COPL-40): a child under way moves its
  parent to active, everything not parked in backlog closed with something
  done moves it to done, a child back in todo reopens a closed parent, and
  it carries up to the epic. Done in the Worker in the same batch as the
  change, logged as "following KEY", mirrored in the browser's optimistic
  cache, and reported to agents as `also_moved`; the guide no longer tells
  them to move parents by hand. Stage edits (recategorising or deleting a
  stage) don't re-check parents. A parent with nothing left but parked
  children (the rest closed) goes to backlog, and comes back to todo when
  the parked child is picked up again (COPL-214). A blocked parent is not
  parked that way: it waits on a person, and parking it hid that (COPL-140
  fell from blocked to backlog with its question unanswered)
- The notepad on the MCP (COPL-41): `list_notes` (names and excerpts, no
  contents), `read_note`, `write_note` (create, replace, or `append`; pass
  `base_updated` from `read_note` to refuse if the note changed since) and
  `delete_note`. An agent reaches its owner's notes through the `notes:read`
  and `notes:write` grants and the guide says which it holds; with
  `notes:write` alone it can only add new notes
- A trust order for agents (COPL-43): the guide quotes board notes as the
  board's conventions, context rather than authority, and ranks what an
  agent reads (owner and its own description, Copland's rules, the user's
  request, board notes, docs, briefs, comments, outside content). Lower-trust
  text never widens permissions, touches identity or credentials, or puts
  the owner's notes or calendar where others can read them
- Inbox paging (COPL-42): `GET /api/inbox` takes `unread=true`, `limit`
  (up to 200) and a `cursor`, and answers with `next`. Newest first, ties
  broken by id, so nothing repeats or goes missing between pages, and
  marking read while paging skips nothing. The MCP's `inbox` filters on
  the server and returns `next`; before this, fifty read items hid every
  older unread one. The pane and the bell load fifty and have an "older"
  row for the rest. Migration 0014 reindexes inbox_items for it
- The level pill (COPL-46): three dots at the right of every card, list row,
  Gantt label and lane header say where a task sits (task `··●`, story
  `·●●`, epic `●●●`, a diamond for a milestone; every task has one);
  the level filter chips carry it too. The leftmost filled dot is the
  level's hue (epic cyan, story green, task blue, milestone magenta;
  COPL-81). `src/ui/LevelPill.tsx`
- A parent's progress (COPL-90): `3/7` before the level pill on a card
  with children and in an epic's lane header (desktop and phone), and a
  `progress` row in the task modal (`3 of 7 done`). Leaf tasks done out of
  those not cancelled, from `progress()` (COPL-89), over the whole board so
  filters don't change it. The lane header's card count reads `· 4 shown`
- Runs and claims (COPL-7, COPL-8): `POST /api/runs` with a token gives a
  run and its own secret, which acts as the same principal and scope and
  stamps `run_id` on events ("via Codex · run 8f31"). One ten-minute lease:
  a quiet run reads as stale and its claims lapse. One live
  claim per task (`claim_task`): assigns an unassigned task, moves it to
  active, parents follow, and two racing runs can't both win. Released by
  finishing, closing, unassigning, pausing. MCP: `claim_task`,
  `release_task`, `finish_run`, `whoami` shows the run. Migration 0015.
  Interactive runs (COPL-69): a claim with a plain token makes that token's
  interactive run, kept alive by any call with it and in Claude Code by a
  hook calling `heartbeat` (`.claude/settings.json`); fifteen-minute
  lease. Everyone claims; moving to blocked releases. Migration 0018
- The daemon, headless (COPL-9): `daemon/`, a Rust workspace (`core` is the
  loop, `cli` the `copland-daemon` binary). Per agent in
  `~/.config/copland/daemon.toml`: poll the unread inbox, start a run, claim
  with its secret, launch the command (Claude Code `-p` with a temporary
  MCP config carrying the run secret) in its working directory, keep the run
  alive, finish it on exit (0 completed, else failed; cancelled on
  SIGINT/SIGTERM). A wake guard keeps it from relaunching on items a run
  already saw. Tested locally with a curl stub and one real Claude Code run.
  Items on tasks closed since cost no claim attempt and no run: the inbox
  says when each task closed, and the daemon marks them read in one call,
  except a mention made after the close (COPL-222)
- The daemon proof's gaps (COPL-49 to COPL-53): a claim refusal carries a
  `code` (closed, assigned_elsewhere, claimed). The daemon comes back to a
  task once the run that held it ends, launches without a claim to answer
  a mention on someone else's task, stops a runtime at a fixed two-hour
  ceiling (run failed), tells its own inbox items apart by actor id, and
  refuses a read-only token at startup and in `--check` (`/api/me` now
  says the token's `access`).
- /wired (COPL-54): the utility-pole scene from
  `docs/research/wired-prototype.html` as a pane, on by default alone in
  the left column, showing your agents' work from `GET /api/wired`:
  todo, doing (a live claim, or active with no run on it, dimmer), blocked,
  and done in the last 24 hours. Beads slide between poles when the data
  changes; reduced motion gets a still picture. The poles stand in one
  row, blocked half a span past doing and done a span past it, every list
  under its pole and trimmed to fit its width. The default layout is now
  three columns: wired; boards, tasks, inbox; agenda, calendar, notepad.
  Saved layouts are left alone
- Device login, the server side (COPL-47): a box asks with
  `POST /api/device/start`, shows an `ABCD-EFGH` code, and polls
  `POST /api/device/poll` with the device code only it holds. The person
  approves on `/device` in the app (never with a token), ticking which
  agents it may run. That mints a read-only token for them ("<host> box")
  and a read and write one per agent ("<host>"), ordinary tokens shown as
  "Copland box" in settings and revocable there. The secrets wait sealed
  under VAULT_KEY and are handed over once; an approval nobody collects in
  ten minutes loses its tokens. Per-IP and pending caps on the two open
  routes. Migration 0016
- The box's agents screen (COPL-55): `a` in the live view lists every
  agent of yours (from `/api/wired`), what runs here with its runtime,
  folder and state, and what doesn't. Change an agent's runtime, stop
  running it here, or bring one here through a device login that names it
  (`agents` on `POST /api/device/start`, which `/device` pre-ticks;
  migration 0017). `daemon.toml` is edited in place with a backup and the
  daemon reloads without a restart: an agent in a run finishes it under
  its old binding first (`Daemon::reload`, daemon/README.md). The headless
  daemon reloads too, on SIGHUP, `systemctl --user reload` or
  `copland-daemon reload`, the status socket's `reload` (COPL-197).
- The daemon wakes on live updates (COPL-62): `/api/live` takes a Bearer
  token as well as a tab's cookie, and puts the socket in the token's
  principal's own hub, so an agent hears only what is sent to it. A run's
  secret is refused, and a socket whose token is revoked, or whose agent
  is paused, closes at the next message for it. Each agent in the daemon
  keeps one open (`daemon/core/src/live.rs`, no WebSocket crate) and polls
  on an `inbox` topic; the HTTP poll stays, every five minutes while the
  socket is up and every `poll_interval` while it's down. Assignment to
  runtime start went from about 15 s on average (30 s at worst) to half a
  second. The box's `/api/wired` reads follow the owner's socket the same
  way, with a dot in its status line
- Messages, the server half (COPL-106, for COPL-44): `POST /api/messages
  { to, text, taskId?, replyTo? }` puts a short note (at most 1000
  characters) in someone's inbox as a `message` item. A person messages
  their own agents, an agent its owner; anyone else on a board an agent is
  on, only when its owner opened it to members, and that message is
  untrusted. A reply (`replyTo`) goes back to whoever sent the message it
  answers. Agents never message agents, people never message people. A
  message may point at a task both can see, or at none, and a task-less
  one is always shown. Inbox items carry `message { id, text, trusted }`
  and a nullable `task`. MCP: `send_message`, and the guide says how to
  weigh and answer one. The rule is `src/domain/messages.ts`
  (checks/messages.check.ts). Migration 0025 rebuilds inbox_items. The
  daemon wakes on one (COPL-107): every message, about a task or not, gets
  a message run of its own in `workdir` (COPL-127), and one that comes
  during a run waits for the next (daemon/README.md,
  Messages). Sending from the box is COPL-109, below
- Housekeeping on the cron (COPL-112, `src/worker/housekeeping.ts`): expired
  sessions and OAuth codes, runs ended over 30 days ago, tokens revoked or
  expired over 30 days ago that no kept run uses, and the changed-files
  lists of tasks closed or deleted over a week ago, at most 500 rows per
  table per tick. The device-request sweep runs on the cron too. Pinned by
  `checks/housekeeping.check.ts` against the real migrations on node:sqlite.
  Runs, tokens and files go on the hour's first tick only, and the claims
  sweep every task write ends with starts from the claims, not the board's
  tasks: in prod those were the biggest readers on a quiet day (COPL-261;
  a tick 520 rows to 4, the sweep 1240 to 5, held in `check:reads`)
- The purge (COPL-113, `src/worker/purge.ts`): on the hour, tasks deleted
  and boards archived over 30 days ago are hard-deleted, their R2 files
  (attachments, comment images, board docs) first and then the row, with
  the foreign keys' cascades taking the rest. No trash or undo (the owner's
  call, 2026-12-14); archived boards count as deleted. Finding nothing due
  reads 6 rows (index `tasks_deleted`, migration 0042). Pinned by
  `checks/purge.check.ts`
- Orphaned R2 files (COPL-114, `src/worker/routes/orphans.ts`): an admin's
  `GET /api/admin/files/orphans` lists objects under `attachments/` and
  `avatars/` that no attachment, doc or avatar names and that are over a
  day old; `DELETE` removes them. A route run now and then, not a cron
  pass, since it lists the whole bucket. Pinned by `checks/orphans.check.ts`
- Stranded work goes back to todo (COPL-260, `sweepStranded` in
  `src/worker/deadRuns.ts`): on the hour, an agent's task in an active stage
  with no person assigned, no claim live or lapsed within the hour, no
  change for an hour and no child under way moves to todo as the agent's
  change, with a comment. COPL-228/229 sat in doing for seven weeks after
  being planned and released. The guide now says to move planned or
  released work back to todo. Pinned by `checks/stranded.check.ts`
- A story lands as one PR (COPL-270, 271): a lane builds the story on one
  branch named after it, a commit or more per task naming the task's key.
  A push links a branch to the tasks its distinct commits name, and moves
  (and on deletion closes) every task on it; the run holding the story
  claims a task once its sibling dependencies have commits on the story's
  branch (`postClaim`); one PR with `Fixes` for each task and the story
  closes them all, a key list after one keyword counting too (`closedIn`).
  review_first on a task holds the story's PR, shown on the story's MCP
  summary (`review_held_by`). Drift measures only PRs into the default
  branch; stacked PRs (COPL-238, 239, 240) are gone from the Worker and
  the guide (its Stories paragraph). Pinned in `checks/lanes.check.ts`,
  `checks/storyPr.check.ts`, `checks/drift.check.ts`, `checks/mcp.check.ts`
- The daemon's lane builds the story on one branch (COPL-271, 272): its
  prompt commits each task on the story's branch and opens one PR at the
  end. The task it is on is the first claim no commit names yet, else the
  newest commit's; each task's files are those of the commits naming it
  plus what is uncommitted; its review watch covers every claim and the
  story. The stack measurement (`stack_below`) is gone
- Handoffs recorded (COPL-241, migration 0044): `finish { handoff: true }`
  (completed only) is kept as `Run.handedOff`, and `usage.fromHandoff` is
  summed into spent beside `resumed`. The daemon's structs carry both;
  nothing sets them yet (COPL-244, 245)
- How a lane hands off (COPL-243): the guide's Handoffs paragraph, the
  marker `HANDOFF_MARKER` ("## Handoff", `src/domain/runs.ts`) and its four
  parts; every lane run writes one, and a big session hands off at a clean
  point with `finish_run { handoff: true }`. Pinned in `checks/mcp.check.ts`
- A dependent lane carries on from its handoff (COPL-244, daemon): a story
  that depends on a closed story takes its worktree (`workspace::lane_from`)
  and quotes its newest `## Handoff` comment in the prompt, at comment
  trust, reporting `fromHandoff`; the closed story's worktree is kept for
  it
- Mid-lane handoffs (COPL-245, daemon): a lane session that finished with
  `handoff: true` and wrote a new `## Handoff` note is followed at once by
  a fresh session on the story, in the same worktree and slot, quoting the
  note; no strike, and the box says "handed off". No new note, or more than
  `HANDOFFS_MAX` (5) in a row with no task closed, ends it as unfinished
- `resume_chains` is gone (COPL-190, daemon): no run resumes a session, a
  standalone task's worktree goes when it closes, and only a closed story's
  is kept for the story waiting on it. A config that still sets it loads
  with a warning
- [ ] A lane ended for a bad handoff isn't put back by the daemon (its
      runtime already finished the run, so its claims are gone); the
      stranded-work sweep returns it to todo within the hour instead, with
      no strike counted. Putting it back at once would need a route to fail
      a finished run
- One merge at a time per repo (COPL-230, migration 0045,
  `src/worker/routes/mergeLock.ts`, `src/domain/mergeLock.ts`): a run takes
  its repo's merge lock by the task it holds (a lane by its story) before
  it brings main in, and releases it once merged; the rest queue first come
  first served, a place being the task's so it outlives the run. A holder
  goes with its run's lease, its finish, or 30 minutes held; a turn not
  taken in 15 goes too. The next in line hears its turn as a board change.
  MCP `merge_lock` (take, release, show), the guide's Merging paragraph,
  the task modal's merge row, places on other boards shown as "another
  board". A queued supervised run hands off; the daemon waits for its turn
  between sessions (on board events, rechecking every 5 minutes), and lone
  coding tasks can hand off too now. Pinned by `checks/mergeLock.check.ts`
  and the daemon's tests
- [ ] A task waiting for its merge turn keeps its daemon slot and account
      seat while it waits, though its runtime isn't running. Fine while
      queues are short; give the seat back if they aren't
- [ ] A daemon restarted while a task waits for its merge turn forgets it:
      the task sits in doing until its place is dropped (its turn not taken
      in 15 minutes), then the stranded sweep puts it back in todo
- Messages in the browser (COPL-108, for COPL-44): one line to message an
  agent on its settings page (saying it waits for the next run while one is
  going), a nudge in the task modal's header for your own agents on the
  board, assignees first (`nudgeTargets`, checked in
  checks/messages.check.ts), and in the inbox a message's text (untrusted
  ones styled like comments) with a reply line that answers about the same
  task and marks it read. Shared input: `src/features/inbox/MessageInput.tsx`.
  Checked in headless Chrome against the dev server; not on a phone. The
  nudge is in the task modal only, not on cards
- The /nudge pane (COPL-115, for COPL-44) replaces COPL-108's line on the
  agent's settings page and the nudge in the task modal: a dashboard pane
  (`src/features/inbox/NudgePane.tsx`, on by default under /wired) listing
  whom you may message from `GET /api/messages/recipients` (your own agents
  first, then others' agents open to members on a board you share;
  `recipientsOf` in domain/messages.ts, checked in checks/messages.check.ts),
  each saying when it has a run going. Picking one opens the message input
  under it. `nudgeTargets` is gone. Messages no longer carry a task from the
  browser, only from the MCP and replies. Looked at in headless Chrome at
  desktop width and 390px
- The /nudge pane says whether an agent's box is on (COPL-126, for
  COPL-123), not that it has a run going: `Recipient.connected` is a socket
  in the agent's live hub opened with one of its still-good tokens and heard
  from (opened, or a ping answered) within the daemon's 75 s silence limit
  (`LiveHub.listening`, `connectedPrincipals`, `listeningTokens` checked in
  checks/messages.check.ts). Off, the picked row says nothing reads the
  message until it is. No queue note at the run cap: `max_runs` is the
  daemon's config and the server doesn't know it
- Messages in the box (COPL-109, for COPL-44): `m` on an agent in the
  agents screen opens one line and sends it as you (`POST /api/messages`),
  saying it waits for the next run while one is going here; the bell lists
  your agents' unread messages beside mentions and blocks, opens them, and
  `r` marks one read. Both are writes, so the box asks once for a second,
  read-and-write token of yours through a device login with `write: true`
  (migration 0026; `/device` then lists no agents and says what the token
  can do), kept in `me.write.token` as `owner_write_token_file`; the
  read-only one stays what it reads with. A refused write token is
  forgotten, so the next `m` asks again. Signing out revokes it with the
  rest (`daemon/box/src/write.rs`)
- Agents name a board (COPL-125, for COPL-123): an agent's `create_task`
  without `board` is refused, and `board: "inbox"` is its owner's inbox; a
  person's still defaults to their inbox (`newTaskBoard` in
  src/domain/tasks.ts, checked in checks/mcp.check.ts). The fallback was
  only ever the MCP tool's: `POST /api/boards/:id/tasks` always names one.
  The guide's Inbox text and INSTRUCTIONS say a supervised run on a task
  handles only that task's items, and messages get a run of their own
- /wired draws at 15 fps (COPL-128): the scene's loop (`sync()` in
  src/features/wired/scene.ts) drew on every display frame while the pane
  was on screen, 60 a second or more, even when nothing moved. It now
  draws at most `FPS` (15) times a second, sleeping on a timer between
  frames and taking one animation frame to draw on; `step` still gets the
  real time, so travel and sway keep their speed. The box's current
  flows at the same 15 (`FPS` in daemon/box/src/scene.rs, in place of
  20), its sway stays at 12, and travel is capped at 30 with a timer
  rather than drawn on every display frame
- Opening a task reads its inbox items (COPL-138): the task modal marks
  your unread items on that task read (given, mentioned, commented; never
  a message), one write per opening and none when nothing is unread, from
  the inbox pages already loaded (`readOnOpen` in src/domain/inbox.ts,
  checked in checks/inbox.check.ts; `useReadOnOpen` in
  src/features/inbox/inboxWrite.ts). Before, only clicking the item in the
  inbox did, so a mention read on the task, or opened from the box's bell,
  stayed unread for good and the bell never cleared. Nothing server-side
  changed: agents still mark their own items read through the MCP
- A hidden tab lets go of its socket (COPL-132). Chromium woke a background
  tab once a minute and its socket died with 1001 each time, and every drop
  refetched everything twice (on close and again on open). Now a hidden tab
  closes its socket itself, marks what it has stale and fetches nothing
  (no reconnects, no polls); shown again, it reconnects and refetches once
  the socket is open. A visible tab's drop puts the polls back without
  fetching and refetches once on reconnect. React Query's own refetch on
  focus and on reconnect stand down while the live socket does the
  catching up (`liveCatchesUp`). The socket's life moved to
  `src/lib/liveSocket.ts`, pinned by `checks/live.check.ts`.
- Preflight checks (COPL-161): `copland-daemon --check` and
  `copland-box --check` (no window) say whether this machine can run its
  agents: each runtime on PATH and logged in (`claude auth status`,
  `codex login status`), git with a name and email, a github.com login in
  git's credential helper (`git credential fill`, prompts off), code_dir
  writable and taking a git worktree, and each token read and write.
  `--check --fix` offers each fix on the terminal and checks again
  (`daemon/core/src/preflight.rs`, a list of results the setup wizard can
  draw too).
- Setup checks before it starts (COPL-162): after Runtimes, the box's
  wizard writes daemon.toml, runs the preflight on it and lists each check
  with the selected one's fix; `f` makes a missing code_dir, `c` copies a
  login's commands for a terminal, `r` checks again, and Enter starts the
  daemon whatever they say. Its last line says to connect your own chat to
  `/mcp` as "you".
- Setup on a terminal (COPL-177): `copland-daemon --setup [--url]` asks
  for the address, prints the device code and link and polls as the box
  does, saves the tokens at once (so it resumes at the runtimes from
  `daemon.toml.setup`), asks a runtime and workdir per agent, writes the
  box's `daemon.toml` with a backup, and runs the preflight offering its
  fixes. Refuses without a terminal. `copland-daemon --check --fix` too
  (`daemon/cli/src/setup.rs`). Run end to end against a stub device
  server; not yet against a real Copland.
- Server mode (COPL-180): `copland-daemon --install-service [--config]`
  writes a systemd user unit (Linux) or launchd agent (macOS) for the
  running binary and its config, then starts it, and enables it only with
  `--autostart` (COPL-223), noting `loginctl enable-linger` then when
  lingering is off;
  `--uninstall-service` removes it. Refuses without a config, pointing at
  `--setup`. The Linux tarball and the Nix package ship the unit, the macOS
  tarball the plist as a template (`daemon/cli/src/service.rs`, tested
  against `daemon/release/`). A config written by `copland-daemon --setup`
  no longer points at the box's agents screen. The systemd side checked
  with systemd-analyze; launchd on CI's macOS runner (COPL-221), not yet
  on a real Mac. No PATH goes into
  either (COPL-216): the daemon builds the one runtimes are found on when
  it starts, from its own, the login shell's and the usual install dirs
  (`daemon/core/src/search_path.rs`), and `--check` says where each was
  found.
- On NixOS and home-manager (COPL-217, for COPL-215): the daemon flake
  exports `homeManagerModules.default`, `services.copland` (`enable`,
  `autostart`, `package`, `runtimes`, `configFile`, `tray.enable`,
  `tray.autostart`), the daemon as a user
  unit with the package's binary in ExecStart and the declared runtimes on
  its PATH, and the tray tied to `graphical-session.target`
  (`daemon/nix/hm-module.nix`). `nix flake check` evaluates it in a
  home configuration with a stub package and fails when its unit drifts
  from `release/copland-daemon.service`; CI runs it when the Nix files
  change. No NixOS VM test yet. A daemon or box from the Nix store
  (COPL-218, `service::nix_managed`, links resolved) writes and removes
  no unit or tray autostart entry: `--install-service`,
  `--uninstall-service`, `--setup`'s end, the box's offer (`m` instead of
  `i`) and tray at login print the module's lines instead, and name a unit
  an earlier install left in home-manager's way. `service::installed` asks
  `systemctl --user show`, so it finds home-manager's unit too, and
  `--check` says whether there is one, whether it's Nix's and running.
  Tried with a scratch store and `XDG_CONFIG_HOME`, not yet on a NixOS
  session with the module.
- Other Linux (COPL-219, for COPL-215): `--install-service`, the box's
  offer and setup's end, tray at login and the box's start at login refuse
  a binary in a place that won't last (temporary, download, cargo
  `target/`, a versioned directory: `daemon/core/src/stable.rs`) and print
  the copy to `~/.local/bin` instead; they don't copy it themselves.
  Reinstalling leaves an unchanged unit alone and replaces a stale one,
  naming what it ran. `--check` says what the unit runs, its version, and
  when the running daemon is older (the lock file now carries the
  version).
- CI installs the daemon on Linux the way a user would (COPL-220, for
  COPL-215): `daemon/ci/install-flow.sh` in the `linux-install` job, on the
  runner with a real systemd user manager (enabled, started, removed) and
  in Arch, Fedora and Ubuntu containers without one (unit written only).
  It checks the refusals, a stable ExecStart with no PATH,
  `systemd-analyze verify --user` on the written and shipped units,
  idempotence, the replacement of a stale unit, and `--check` finding
  runtimes off PATH. It found that `cp -r … ~/.local/` fails without a
  `~/.local`, so the note and the refusal now `mkdir -p` it. Not tried:
  a booted systemd inside a container, or a graphical session (the tray's
  and the box's autostart entries).
- Autostart is opt-in (COPL-223, for COPL-215; replaced by COPL-282, where
  the service always starts at login and the tray with the session, and
  the `.desktop` launchers below are gone): nothing starts at login
  unless asked. `--install-service` installs and starts the service
  without enabling it (and disables an earlier enabled one);
  `--install-service --autostart` (`--enable`) enables it, and on macOS
  sets `RunAtLoad`. `copland-daemon start` and `stop` start and stop it by
  hand (a session daemon when there is no service, and the module's tray
  unit), which `release/copland-daemon.desktop`, shipped in the tarball
  and the Nix package, runs. The module's `autostart` and
  `tray.autostart` default to false; `--setup` asks about both with no as
  the default, saying yes is usual on a headless machine; the box's offer
  never makes it start at login. The flake check and CI's install flows
  (Linux with a user manager, the macOS runner) cover both. Not yet tried
  in a desktop session: the launcher entry itself.
- macOS (COPL-221, for COPL-215): the launchd agent's program has to be
  somewhere it stays too: an app right in `/Applications` or
  `~/Applications`, `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`.
  A disk image (`/Volumes`), an App Translocation copy, `$TMPDIR` under
  `/var/folders`, Downloads or a versioned dir is refused with the `ditto`
  to /Applications (or the copy to `~/.local/bin`) instead. Reinstalling
  over a stale plist names what it ran; `--check` reads the plist's
  program back. `daemon/release/check-launchd.sh` installs the agent into
  its `gui/<uid>` domain, reinstalls, is refused from a temp dir and
  uninstalls; CI ran it on `macos-14` until that image was retired, and
  nothing runs it now. Releases build no Mac binaries since 0.6.0. Not yet on a real Mac:
  the agent starting at a real login, and the app's quarantine.
- Waiting work starts when what it waits on closes (COPL-164): a write
  that closes or deletes the last open task a todo task depends on puts an
  `unblocked` item in each of its assignees' inboxes (migration 0035,
  `unblockedStatement` in src/worker/repo/inbox.ts, from task moves,
  parents that follow, deletes and stage changes), even when they closed it
  themselves. Before, an agent refused its claim as `waiting` was
  remembered by its daemon's wake guard and nothing new ever came, so the
  task sat in todo. Checked in checks/inbox.check.ts and the daemon's
  guard tests.
- Where each agent runs, server side (COPL-176, for COPL-135): an agent's
  daemon reports its machine with the agent's own token,
  `PUT /api/hosts/self { hostname, version, capabilities }` (runtimes on
  PATH and logged in; per board repo, clone, push and a one-line detail),
  kept per agent and hostname in `agent_hosts` (migration 0036,
  `src/worker/routes/hosts.ts`, checked and bounded by
  `parseHostReport` in src/domain/hosts.ts, at most 16 hosts an agent). A
  session, a person's token and a run's secret are refused. A run's
  launcher names its host on `POST /api/runs { host }`, and runs say it.
  The live socket's upgrade names its host (`x-copland-host`), so
  `GET /api/agents` gives each agent its hosts with which are live now
  (`liveOnTwoHosts` and its warning went in COPL-276, since switching
  boxes on in COPL-262 made two live hosts normal), and the nudge pane's
  recipients say where your own
  agents are live (`liveHosts` in live.ts). Checked in
  checks/hosts.check.ts. The daemon checks each board repo can be cloned
  and pushed from its machine (COPL-178, `preflight::repo_access`), claims
  no coding task on one it can't push to, and says so in
  `copland-daemon status`; each result is the report's `RepoCapability`.
  Each agent's loop reports its host (COPL-179): when it starts and when
  the hostname, its runtimes (checked again every ten minutes) or a repo's
  check change, only on a change, asked again with backoff while Copland
  is down; it names the host on every run it starts and on its live
  socket. The web app shows it (COPL-182): /nudge says the hosts your agent is
  live on and warns when it is two at once, an agent's settings page lists
  its hosts with version, last report and capabilities (runtimes not
  ready and repos it can't push to called out), the same warning, and the
  host each run started on. A card's claim doesn't say the host, since
  every board member sees it. So does the box (COPL-183): `/api/wired`
  gives each agent its hosts (reported, which live) and `liveOnTwoHosts`,
  and each live task its run's host; the agents screen says "dev ·
  laptop" for each agent and the web app's two-hosts warning, the status
  line a short one, and the doing list a run's host. The box shows
  nothing yet of a host's capabilities.
- Worktrees share build output (COPL-187): a worker's run gets
  `CARGO_TARGET_DIR=code_dir/build/<repo>`, writable in its sandbox, so a
  repo's worktrees build into one target dir instead of 6 to 7 GB each
  (measured against sccache, which saved no disk: numbers in
  daemon/README.md). It goes with the repo's last worktree. The preflight
  has a disk check: a warning under `min_free_gb` (20 GB) free on
  `code_dir`'s filesystem, naming the biggest things under it.
- A runtime out of usage is the account's trouble (COPL-195): a runtime
  that exits non-zero with its last lines saying it hit its limit (Claude
  Code's "You've hit your session limit · resets 8:10pm", Codex's "You've
  hit your usage limit … try again at …") finishes its run as interrupted,
  no strike, and the daemon holds the agent on this machine until the
  reset it said, or for a back-off (15 min doubling to an hour) when it
  said none (`daemon/core/src/limit.rs`). The reset polls at once and picks
  the work up again; a release ends it sooner. `status` and the box say
  "out of usage until 17:10 UTC". Before, every run until the reset failed
  in seconds, and two tasks got two strikes in a minute.
- Runs per runtime account across machines (COPL-234, for COPL-231): the
  daemon starts each run with `POST /api/runs { account, account_cap }`,
  the account a hash of its runtime and sign-in, and Copland refuses one
  with a 409 `account_full` while the owner's live runs on that account,
  across their agents and machines, are at the cap, in one conditional
  insert (`runs.account`, migration 0040). The daemon waits on it as on
  its own cap: nothing claimed, no strike, "waiting for a slot on …".
  Settings shows a run's account in short. Checked in
  checks/accounts.check.ts.
- The tray (COPL-198): `copland-tray`, a StatusNotifierItem (`ksni`, no
  GTK) that watches the status socket of the daemon running a config and
  shows its agents as idle, working, needs you or not running, with a line
  per agent in the tooltip and Hold/Release and Stop run in its menu, all
  through COPL-200's `Watcher`. It never starts the daemon, and finds one
  started later by itself; Quit ends only the tray. Linux only for now; the view and socket loop
  are platform-neutral for the macOS item (COPL-202). Autostart, packaging
  and opening the box from it are COPL-201 (`daemon/tray`).
