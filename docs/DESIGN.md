# Design System — "Splits"

The dashboard is one terminal surface split into panes, after tmux, with
the near-black `divider` ground showing in the gutters between them. There
are no cards: no radii, no shadows, no blur, no filled widget headers.
Global state (clock, weather, inbox, session) lives in a statusline bar
fixed to the top of the screen.

## Tokens & Theming

Every color routes through semantic role variables defined in `src/styles/themes.css` as
raw RGB triplets (so Tailwind can apply alpha) and mapped to Tailwind color
names in the `@theme` block of `src/styles/index.css`. **Never use hex values or theme-specific colors
in components — only the role classes below.**

| Role | Class examples | Use |
| --- | --- | --- |
| `surface` | `bg-surface` | pane background |
| `raised` | `bg-raised` | inputs, hover rows, selected states |
| `bar` | `bg-bar` | statusline, filled chrome |
| `divider` | page ground behind the panes, `border-divider` | gutters between panes, hairlines inside them |
| `ink` | `text-ink` | primary text |
| `bright` | `text-bright` | emphasized text (titles, prices) |
| `muted` | `text-muted` | secondary text, idle icons/labels |
| `faint` | `border-faint`, `text-faint` | input borders, disabled, rule lines |
| `accent` | `text-accent`, `border-accent` | focus, hover, active pane, links |
| hues | `red orange yellow green magenta blue cyan teal` | data only: errors, gains/losses, account colors, save states |

Themes are `[data-theme="<id>"]` blocks in `src/styles/themes.css` overriding the same
variables. Registry + labels live in `src/domain/themes.ts`; `src/lib/theme.ts` applies
`data-theme` on `<html>` and saves it to the user's settings (cached in localStorage for first paint). The
switcher is settings › theme (`src/features/settings/Dashboard.tsx`); each
row carries its own `data-theme` attribute so its swatch/colors preview that
theme for free.

Shipped themes: `nord` (default), `tokyo-night`, `dracula`, `catppuccin`
(mocha), `gruvbox`, `one-dark`, `solarized`.

**To add a theme:** add one `[data-theme="x"]` block in `src/styles/themes.css` (all 17
variables, RGB triplets) + one entry in `src/domain/themes.ts`. No component changes.
The daemon's window keeps a copy of the table in `daemon/box/src/theme.rs`; add it there too
(its test reads themes.css and fails when the two differ).

## Visual Language

- Typography: JetBrains Mono, base 14px (`html`), weight 400 everywhere —
  only calendar day numbers in the month grid use `font-medium`. Pane titles
  are `text-lg` with `tracking-[0.14em]` — the largest type on the page;
  labels are `text-label` / `text-meta`.
- Semantics of the hues: green = done/positive, red = danger/negative,
  yellow = dirty/attention, blue = info/widget titles, magenta/orange/teal =
  account & event colors. `accent` is reserved for interactivity (focus,
  hover, active, today) — don't use it as decoration.
- Stages and labels carry a tone (0-7), which `src/ui/tone.ts` maps to the
  hue roles: blue, yellow, magenta, green, red, orange, cyan, teal. A
  stage's colour is its tone, picked by the owner; its category never
  colours anything. New boards follow the hue semantics: backlog cyan, todo
  blue, doing yellow, blocked red, done green.
- Corners: **square everywhere**. `rounded-full` survives only on spinners
  and event dots.
- Depth: none. Separation comes from `divider` hairlines and `raised` fills.

## Layout

- What is on the dashboard and in the statusline comes from the widget
  registry: `src/domain/widgets.ts` lists every pane and statusline item
  (id, name, default on or off, always-on, what it needs), and
  `src/app/widgets.tsx` maps each id to its component. The personal
  `dashboard` setting is the arrangement: `columns`, one to three of them
  (the count is the person's choice), each the panes in it top to bottom,
  and `topbar`, the statusline left to right. A new pane is an entry in
  each file.
- `App.tsx` renders exactly the setting's columns as a
  `grid lg:grid-cols-{n} gap-4` on a `bg-divider` page ground, an empty
  column included (it keeps its width, as on the map); columns are
  `flex flex-col gap-4`; every pane is `bg-surface`. Below `lg` the columns
  are `contents` and the panes stack in one column with `gap-2` between
  them, edge to edge sideways below `sm`, in reading order: the first
  column top to bottom, then the next. By default there are three columns:
  wired and nudge; boards, tasks, inbox; and agenda, calendar, notepad. Wired
  comes first because with no agents yet it is where making one starts, and
  a phone gets the work before the calendars. Changing the default never
  touches a layout someone has saved. A pane switched on
  by a click rather than a drop lands at the end of the shortest column
  (the rightmost of equals).
- The statusline (`src/features/shell/StatusLine.tsx`) is fixed to the top,
  `h-11 bg-bar text-base`, `z-[55]` (above the login overlay z-50, below
  modals z-[60]); `main` gets `pt-11` to clear it. Left: the pole mark,
  `copland`, your avatar and handle (opens settings › profile), and when
  the Worker answers with a newer build than the tab runs, "new version ·
  reload" in `accent` (a reload icon standing in for the mark on a phone;
  it never reloads by itself). Right, in the setting's order and only when
  on: the readouts (weather, which needs a place; moon phase; date and
  clock), `│`-separated; then icon buttons without separators: the inbox
  bell (unread count beside it in `accent`, quiet `text-muted` with none;
  opens the inbox list in a modal on any screen), customize (opens
  settings › widgets), settings (gear) and log out (`hover:text-red`),
  each with a `title` and `aria-label`. Below `sm` it keeps the mark,
  weather, clock and the icons but customize, and a `⋯` menu holds the
  date, the moon when on, and "customize dashboard".
- Moon phase glyph (`components/ui/MoonPhaseIcon.tsx`): 16px SVG, dark disc
  `fill-bar stroke-faint`, lit region in `currentColor` (`text-ink`). The lit
  shape is limb arc + half-ellipse terminator so it morphs continuously
  rather than snapping between eight icons; waxing lights the right side
  (northern hemisphere). Phase name shows at `lg:` and up in `text-muted`
  with underscores (`waxing_gibbous`); hover title gives name, % lit, day.

## Primitives

- `components/ui/WidgetFrame.tsx` — the pane. Header is a rule line:
  `── /title ────────` with the slash-title embedded (`text-blue`, accent on
  pane hover, matching rule color shift). Controls (resize, collapse) sit at
  the rule's right end and appear on hover (always visible on touch). A
  string title makes the pane collapsible, remembered in localStorage.
  Body is `p-4 text-ink`. `bodyStyle`/`bodyClassName` for sizing tweaks.
- `components/ui/ModalFrame.tsx` — square floating pane from `sm` up,
  a full-screen sheet below it. `bg-surface` with a
  1px tone border (`default` faint / `info` blue / `danger` red), plain
  backdrop `bg-black/70` (no blur). ESC + overlay click to close. No footer:
  a view's actions (edit, `DeleteButton`) are icons in `headerActions` beside
  the X, and a form ends with `FormActions` (cancel, then the action) inside
  the body, as nord-dash did. Something you open opens to read: the task
  modal shows its fields as text, and the pencil beside delete (a tick with
  "done" while editing) switches to the form; Escape leaves the form first,
  then the modal. Its header starts with a link icon for everyone that
  copies the task's own link (a green tick and "copied" for a moment), and
  opened over the dashboard its key is that link, `text-faint` going
  accent on hover. A `?task=` key the board doesn't have shows as one
  `text-yellow` line under the filter bar with an × to drop it.
- The one-line message input (`src/features/inbox/MessageInput.tsx`)
  is the same everywhere: a field and a `send` button that turns green
  and says "sent" for a moment, a refusal in red under it.
- The /nudge pane (`src/features/inbox/NudgePane.tsx`) is a list of
  agents, one row each (avatar, handle in `text-ink`, `pointer-coarse:py-3`
  for a finger), with `box on` in `text-green` at the right while the
  daemon running it is connected, `box off` in `text-muted` while not.
  Your own agent's row adds the hosts it is live on after its handle,
  `· laptop` in `text-faint` (COPL-182); live on two at once is no
  warning (COPL-276). Someone else's agent never says where it runs. A
  picked row turns `bg-raised` with its handle in accent, and opens the
  message input under it, after a muted line saying nothing reads the
  message until its box is connected when it is off. Picking it again
  closes it. With nobody to message it says so, `text-muted`, with an
  accent link to settings › agents, as /wired does.
- The /desk pane (`src/features/desk/DeskPane.tsx`, a proof of concept,
  COPL-254) is a chat, sized for a phone first: it holds its own height,
  `min(36rem, 70svh)`, so the box stays in reach, and keeps to the bottom
  as lines arrive unless you scrolled up. What you said is a block in
  `bg-raised text-bright` with a `text-muted` `›`; Desk's answer is plain
  `text-ink`; each tool call it made is one `text-xs text-muted` line,
  `↳ moved LNCH-2 doing`, `text-red` with the refusal when one was
  refused. Task keys anywhere in them are accent links to the task. While
  it works the answer streams in with a `bg-muted` block cursor, running
  tools pulse, and the header's meta says "working…"; a run that ended
  without an answer leaves one `text-xs text-yellow` line saying why. A
  "New chat" (a Pi reset, the pen icon among the header's controls) shows
  as a `text-faint` rule with the words in it. The header's subtitle says
  how full the context is, `12k / 128k` from the last model call's prompt
  tokens, `text-muted`, `text-yellow` past half, and nothing after a new
  chat until the next answer (COPL-258). The box is a textarea that
  grows to four lines, enter sends and shift+enter breaks the line; while
  Desk is busy and the box is empty its button is "stop", red on hover.
  New cards Desk proposes are a `border-faint` block: a `text-xs
  text-muted` line naming the board and parent, each card's title in
  `text-bright` with its brief `text-xs text-muted` under it (four lines
  at most), and two buttons: "approve all N", `border-green text-green`,
  taking the width, and "reject", red on hover. Once answered the buttons
  give way to one `text-xs` line: the new keys in `text-green`, "rejected"
  in `text-muted`, or what went wrong in `text-red`. While one waits the
  header's meta says "waiting for you". News, what reached Desk's inbox
  besides your requests ("@ada commented on LNCH-8: …"), is a `text-xs
  text-ink` line behind a `border-l-2 border-muted` rule, placed among
  the rest by time.
  Off by default in the widget registry: each message spends model quota.
- `src/features/shell/StatusLine.tsx` — statusline and phone menu; its
  readouts are in `topbar.tsx`, the inbox bell in
  `src/features/inbox/InboxBadge.tsx` (the same `InboxItems` list as the
  /inbox pane; opening an item swaps the modal for the task, closing the
  task comes back to the list). The list loads fifty and ends in a muted
  "older" row while there are more. A message shows its text under the
  sender line (`text-sm text-ink`, or styled like a comment, `text-xs
  text-muted`, when it is untrusted) and a muted `↳ reply` under it that
  opens the message input in place; once sent it reads "replied" in green.
  A message's claim (the run handling it, COPL-124) is for runs and isn't
  drawn.
- The /boards pane always ends with a `+ new board` row (muted, accent on
  hover) for people; with only the inbox it adds a line saying what a board
  is for. Agents never see it, since only people make boards.
- `src/features/board/ShareModal.tsx` — who is on a board, and adding
  people or your agents by handle (one picker, agents after people). Rows
  are fixed columns: avatar, handle, a fixed-width role, and a fixed
  right-aligned slot for leave/remove that stays even when empty, so every
  row lines up. Inviting by email sits behind a quiet link at the bottom.
- `src/features/board/FilterBar.tsx`: one `bg-surface` row under the board
  header, over every view. A search input in the standard style (`/`
  focuses it, Escape clears it), then chips that read like the view switch
  (`text-accent bg-raised` on, `text-muted` off): levels (each with its
  level pill after the name), labels (in their
  tone when on, `text-faint` off), an assignee select, `under…` (a
  search-and-pick dropdown of tasks, those with children first) which
  becomes an `under KEY ×` chip in `text-accent` (`text-red` when the key is
  not on the board), and `show older` (`older shown` when on, with a
  `more` chip after it while another page of older closed tasks is there to
  fetch, pulsing while it loads). When anything is hidden,
  `n of m shown` and `clear` sit at the right in `text-xs`. On a phone the
  search and a `filters n` toggle stay; the rest folds under them. A card's
  or list row's parent is a `↑ KEY` in `text-muted` (accent on hover) that
  scopes the board to that parent instead of opening the task.
- `src/features/board/LanesView.tsx`: the kanban by epic (`?group=epic`,
  a `by epic` chip after the view switch, styled like it). One sticky row
  of stage headers (the column header style, on `bg-divider`) over lanes
  split by the same 1px gaps. A lane header is a `bg-surface` strip that
  stays at the left while the lanes scroll sideways: a chevron (folds the
  lane, remembered per browser), the epic's key in `text-faint`, its title
  in `text-bright` (`text-muted` struck through when closed; accent on
  hover, opens it), its stage in the stage's tone, its progress (`3/7`,
  below), how many cards the lane shows as `· 4 shown` in `text-faint`,
  and `under` (scopes the board to the epic). Cells are
  `bg-surface` drop targets; a cell that refuses a drop says why in a
  `text-xs text-muted` line instead of a drop marker. Cards drop the
  `↑ KEY` when the parent is the lane's epic.
- `src/features/board/BoardDocsModal.tsx`: a board's notes and docs, behind
  the book icon in the board header, which everyone on the board sees (the
  gear is owners only, and editors write these). Notes read as plain
  pre-wrapped text with a pencil to edit, and a `n/1000` counter while
  editing. Docs are list rows like attachments: icon, name, size and date,
  then the description or excerpt on a `text-muted` line under it; the
  pencil and the remove X appear on hover. A text doc opens in place as a
  `bg-raised` `<pre>` with a back arrow; anything else opens through the
  attachment route in a new tab.
- `src/ui/LevelPill.tsx` — where a task sits in the plan, at a glance:
  three dots in a 16×6 SVG filled from the right by depth (task `··●`,
  story `·●●`, epic `●●●`), empty ones smaller `fill-faint`. The leftmost
  filled dot carries the level's hue and the others stay `fill-muted`: epic
  `fill-cyan`, story `fill-green`, task `fill-blue`. A milestone is off
  that ladder: one `fill-magenta` diamond in the same footprint. Every task has a level (COPL-85), so every task has a pill. It carries the level name as
  `title` and `aria-label` (`decorative` hides it where the name is written
  beside it). It always sits at the right: top right of a card on the
  title's first line (the title wraps beside it, never under it), the last
  column of a list row, the right end of a Gantt label, a lane header and
  the `under…` picker, after the stage in the task modal's title.
- A parent's progress (`ProgressCount` in `src/features/board/TaskRow.tsx`):
  `done/total` of its leaf tasks (`progress()` in `src/domain/tasks.ts`,
  counted over the whole board, never the filtered view), `text-xs`
  tabular, `text-muted`, `text-green` once every one is done. Only a task
  with children has one. It sits just before the level pill on a card, and
  after the stage in an epic's lane header (after the title in a phone's
  lane section). The task modal spells it out in a `progress` row under
  `level`: `3 of 7 done` in `text-ink`, green when complete.
- `src/features/board/TaskCode.tsx`: a task's code from a connected
  GitHub repo. States use the hues the way GitHub does: open `text-green`,
  draft `text-muted`, merged `text-magenta`, closed `text-red`; CI is a
  word after it (`ci passed` green, `ci failed` red, `ci running`
  yellow), then an open PR's drift when it asks for something (`behind main`
  muted, `main moved: re-check` yellow, `re-checked` green). The task modal has a `code` row, PRs as icon, `#12` in
  `text-muted` and the title in `text-ink` (accent on hover, opens GitHub),
  a deleted branch struck through, and the repo in `text-faint` only when
  the task has code from more than one. A card shows one PR on its meta
  line, after files: icon and number in the state's hue and a `•` in the
  CI's; a click opens GitHub, not the task. Board settings › code
  (`RepoEditor.tsx`: GitHub, then "or plain git", a remote any owner can set) lists repos with when GitHub was last heard from in
  `text-muted`, `text-yellow` while it never has, and a two-step
  `disconnect` like archive. For an admin, a select of the App's repos
  and `connect`, then a `text-xs text-muted` line with the install link
  in `text-accent`; for anyone else, one muted line saying an admin
  connects repos. Settings › instance › github (`GithubSection.tsx`) is
  the App: a `create GitHub App` button, or its name, owner, an `install
  on repos` link styled as a button, and a two-step `forget the app`.
- The task modal's `merge` row, shown on a board with a GitHub repo (or when it is already on): a `Checkbox` labelled "review first: the agent opens the PR, a person merges it" in the form, one `text-ink` line in the read view when on, nothing when off. The new task form has the same row and checkbox on a board with a GitHub repo, off by default, and sends it on create.
- Overlap (`TaskOverlap.tsx`, COPL-105): an open card whose task shares changed files with other open tasks shows a `Files` icon and how many tasks on its meta line, after the PR badge and `review`, in `text-muted` like the other counts: it is information, never a warning hue. Its `title` names them: `shares 3 files with COPL-12, 1 file with COPL-15`, the first four and the rest counted. On a board with a repo, the task modal has an `overlap` row once the task has reported its files: each other task as a link (key `text-muted`, title `text-ink`, accent on hover) with who is on it in `text-muted` and how many files in `text-faint`, its shared paths below in `text-xs text-muted`; past three tasks, and past three paths per task, a `N more` button in `text-muted` folds the rest. Last, in `text-faint`, how many files this task's own list has and when it was reported.
- An open card with review first says `review` on its meta line, right after the PR badge: `text-muted`, or `text-yellow` while its PR is open (not a draft) and waiting for the person who merges it. Its `title` says what it means. Nothing on a closed task.
- A card a run is working on right now (a live claim, routes/runs.ts) says
  so at the right of its meta line, before the avatars: `dev is on this`
  in `text-muted`, the agent's name without the owner, then in
  `text-faint` what kind of run: `· run 8f31` for a supervised one (the
  daemon's), `· Claude Code` (the client, or `chat`) for an interactive
  one. It truncates rather than overflow a narrow column. The full handle,
  the kind and the run are in `title`. Nothing for a lapsed claim or a closed task. A
  task's history adds `· run 8f31` in `text-faint` after "via", and an
  agent's settings page lists its latest runs, each with its kind in
  `text-faint` and the status in a hue:
  running `text-ink`, stale `text-yellow`, failed `text-red`, completed
  `text-muted`, cancelled `text-faint`, and `at laptop` in `text-muted`
  for the host its launcher started it on, then `on account 3f2a91` in
  `text-faint` for the runtime account it ran on (COPL-234), only ever
  the short hash. A card's claim doesn't name
  the host: where an agent runs is its owner's to know, and a card is
  every board member's.
- An agent's settings page (COPL-182) has a `hosts` group above its runs:
  each machine its daemon reported, the latest report first, its name in
  `text-ink`, `live` in `text-green` or `reported 14:03` in `text-faint`,
  `version 0.9.3` in `text-faint` at the right; under it in `text-xs
  text-muted` its runtimes (one not on PATH or not logged in in
  `text-yellow`, saying which) and the repos it pushes to, then a
  `text-yellow` line for each repo it can't clone or push to, the daemon's
  detail after it in `text-muted`. The page's hint under the agent's
  handle is the usual line, or, for a paused agent, that it is paused.
- While a run holds the task, the task modal's comment box has a line
  above it (COPL-139) in `text-xs text-muted`, the handle in
  `text-accent`: "berker-z/dev is working on this. It sees new comments
  at its next step." for a run whose runtime asks for them at every step
  (the heartbeat hook), "...when it next reads the task." for any other.
  Nothing for a lapsed claim or a closed task. For the run's owner it is
  followed by the run's steps (COPL-278), indented behind a
  `border-divider` rule: a `text-faint` head ("run 8f31 on wired · 12m · 14 steps
  · $0.84 · …", then "· possibly stuck" in `text-red`), and one line per
  step, newest first, the newest in `text-ink`, each with how long ago in
  `text-faint`; with none, "no steps reported yet", or "steps not
  reported" for a run whose launcher can't report them (COPL-312).
- The /wired status strip's now-line for a running agent (COPL-278): its
  name, a `text-yellow` ● (`text-red` when it looks stuck), the task, the
  box in `text-faint`, the elapsed time, then the current step and how
  long ago in `text-muted` (`text-red` when stuck, cut to 28 characters;
  with no step, "no step yet" in `text-red` when stuck, "steps not
  reported" in `text-faint` when its launcher can't report them),
  and the cost so far in `text-faint` (the tokens so far while a run says
  no cost, as Claude Code does until it ends).
- `src/features/wired/`: the /wired pane, the one place the app draws
  pixel art. `scene.ts` draws on a canvas in logo pixels (LogoMark's
  16-unit grid: the same rectangles, a 2×2 lamp on each head) and the
  canvas is scaled by a whole number with `image-rendering: pixelated`:
  the largest of 2 to 4 that fits the column. The four poles stand on one
  ground line (blocked half a span past doing, done a whole span past it;
  doing's short wire goes to blocked, its long one sags under blocked's
  arms to done) and every list hangs under its pole on one row: todo
  centred, doing flush right with its pole, blocked centred, done flush
  left. Each list has a width from the scale and shows the longest line
  form all its lines fit: a live doing line is at its longest its now
  (COPL-280: "COPL-276 dev · wired · 6m00 · edit setup.rs · 8s ago · $0.90",
  the agent and the step in `text-red` when it looks stuck), then drops
  the box and the cost, then the step, then its timer, then its agent; blocked
  its agent, then the ▲; done its ✓. Colours are the role variables, read with `getComputedStyle` and
  re-read when `<html>` changes theme; nothing is hard-coded. Wires are
  `muted` mixed into `surface`, tinted 30% toward the hue of where they
  lead; poles are `ink` at 55%. Beads (2×2) and lamps take the stage hues:
  todo blue, doing yellow, blocked red (blinking), done green (fading as it
  rides off). Current along a working wire is yellow. The tuning came from
  `docs/research/wired-prototype.html` and is fixed in constants. All text
  is DOM in the app font at 11px: headers `text-faint`, lit in their hue
  when the pole has something; todo keys `text-blue`, doing `text-ink`
  with the agent `text-yellow` and the timer `text-muted`, blocked
  `text-red`, done `text-green` fading with age; a ticket opens its task.
  Under the lists, outside the canvas, each agent's boxes (COPL-267):
  `boxes` in `text-faint` and the agent's name in `text-ink`, then a row
  per box: hostname in `text-ink` and `live` in `text-green` while it is
  connected, both `text-faint` with `seen 14:03` when it is quiet, its
  runtimes `text-muted`, and at the right a `role="switch"` text button,
  `[on ]` in `text-green` or `[off]` in `text-muted`, `hover:text-accent`.
  An agent with every box off says `all off: nothing runs` in
  `text-yellow`. A switch that would turn off a box with a run going asks
  on a `text-yellow` line with an accent confirm and a muted "keep it".
  Every box starts off and a box that is off is held, so daemons run as
  always-on services on every machine (COPL-268): this switch, not
  starting or stopping a daemon, is how you choose where an agent works.
  A `bg-bar` strip under it sums up each agent. Under reduced motion it is
  a still picture, drawn only when the data changes.
- `src/ui/Avatar.tsx` — someone's picture, or their initials in a
  `border-faint text-muted` square when they have none. Square like
  everything else, sized in px to sit on a text line (16 in rows, 18 in
  lists, 72 on the profile page). People are named by handle, lowercase,
  next to it.
- `components/ui/Checkbox.tsx` — shared checkbox (checked green, unchecked
  muted, `focus-visible:ring-accent`).

## Touch

- `pointer-coarse:` is a touch screen, `pointer-fine:` a mouse. Size by
  pointer, layout by width: a tablet is wide and still needs big targets.
- `tap` (in `index.css`) gives an icon button a 40px hit area on touch and
  changes nothing under a mouse. Bordered buttons add `pointer-coarse:py-2.5`.
- Inputs, textareas and selects are 16px on touch (an unlayered rule in
  `index.css`, so it beats `text-xs`); smaller makes iOS zoom on focus.
- Controls that appear on hover are `pointer-fine:opacity-0
  pointer-fine:group-hover:opacity-100`: always visible on touch.
- In code, `useTouch()` and `usePhone()` (`src/ui/useMediaQuery.ts`) are the
  same two questions.
- No HTML5 drag on a touchscreen. A long press (`src/ui/useLongPress.ts`,
  touch pointers only) stands in for it: on a board card it opens MoveSheet,
  a "move to…" list of stages. The Gantt is read-only on touch; a tap opens
  the task. The dashboard map drags with pointer events instead, so it
  works by finger, but only from a block's grip (`touch-none`), leaving
  the rest of the block to scroll the page.
- Short menus pass `fit` to `ModalFrame`: a bottom sheet on a phone instead
  of the full screen.
- The board on a phone: kanban columns are an `85vw` scroll-snap strip with
  stage chips above it; the view switch wraps onto its own row. Grouped
  by epic, each column lists its cards in lane sections under a
  `text-xs` header (key `text-faint`, title `text-muted`; a tap opens the
  epic); a lane with nothing in that stage has no section there.
- An installed app (`public/manifest.webmanifest`, standalone) takes its
  title bar colour from `theme-color`, which follows the theme's `--bar`.

## Usage Patterns

- Inputs/textareas/selects: `bg-raised border border-faint px-3 py-2
  focus:border-accent focus:outline-none text-ink placeholder-muted`. Never
  `border-2`, never rounded.
- Buttons: text-style (`text-muted hover:text-accent`, often bracketed like
  `[ REFRESH ]`) or bordered (`bg-raised border border-faint hover:border-accent
  hover:text-accent`). Filled buttons only for modal primary actions
  (`bg-blue`/`bg-red` + `text-surface`).
- List rows (todos, events, notes): flat, `border-b border-divider`,
  `hover:bg-raised`, tight `py-2`. Row actions hidden until hover.
- Error banners: `text-red border border-red/60 bg-red/10`, uppercase code
  first (e.g. `! TODO_SYNC_FAILED: …`).
- Agenda events: time (muted, tabular) · 2px account-color bar · title
  (`components/calendar/EventItem.tsx`). Month grid: today is an inverse
  accent block (`bg-accent text-divider`); event days get a 4px blue dot.
- Calendar error banner: show the error code in uppercase and, when token
  refresh fails, append a tiny secondary line listing the affected account
  emails.
- Connected Accounts modal: flat list with `divide-divider` separators; each
  account row expands into a checklist of that account's calendars
  (`shown / total` as secondary metadata, shared `Checkbox`, tiny muted role
  labels).
- Re-auth pattern: understated bordered `REAUTH` text button (`border-blue/60
  text-blue`) next to the failing account; same affordance recovers primary
  and linked accounts. Failed connect/reauth reports the actual OAuth cause
  (`CALENDAR_REFRESH_TOKEN_MISSING`, `invalid_grant`), not a generic toast.
- Login auth feedback: GIS load failures surface in the inline auth error
  banner; sign-in button stays disabled while GIS is unavailable or auth is
  pending, with concise uppercase status text; popup-open failures fall back
  to full-page redirect OAuth.
- Notepad: autosized textarea in the standard input style; icon-only header
  actions; save icon color reflects state (`text-yellow` dirty, `text-green`
  saved, `text-blue` saving). The note's name sits left of the icons as a
  `text-label`-style button that turns into an inline input to rename. The
  picker is a `sm` modal of flat rows: name, then a muted one-line snippet.
- Markets rows: label (`text-bright`, tracked) over a muted unit line
  (`/USDT`, `/MCAP`, `/FLOOR`); value right-aligned and tabular, change below
  it in green/red with `[^]`/`[v]`. A `LAST_SYNC` / `[REFRESH]` rule line
  sits above the rows.
- Missing key or setting: say so quietly where the data would be. A pane
  that can still show something adds one `text-xs text-faint` line that
  opens settings on click (`hover:text-accent`); a pane that can show
  nothing without it explains in `text-muted` and offers `[ OPEN_SETTINGS ]`.
- Settings › widgets is a map of the dashboard
  (`src/features/settings/WidgetMap.tsx`, loaded lazily): a
  `border-faint bg-divider` miniature screen with a `bg-bar` strip of
  statusline chips on top and one lane per column under it, and a
  `[1][2][3]` column-count radio above it. A pane is a `bg-surface` block
  with a pane-style rule title (`/name` in `text-blue`, accent on hover),
  a grip, and a little sketch of what it shows in `faint` bars (calendar
  today in `accent`, markets ticks in green/red and the wired poles' lamps in their stage hues, as data). Always-on
  widgets carry a `Lock` in `text-faint`. An empty lane is a dashed
  `outline-faint` box saying "drop panes here". Switched-off widgets sit
  in a dashed tray below: name, kind, description, and a `+`.
  Dragging (pointer events; a mouse anywhere on a block, a finger by the
  grip) draws a ghost of the block tilted 1.5° with an `accent` outline,
  and the map reflows around a dashed `border-accent bg-accent/5` slot
  where it would land, blocks gliding there (160ms FLIP, off under reduced
  motion); the target lane's outline turns `accent`, and the tray turns
  `border-red` with "… is always on" for a widget that cannot go. Each
  block is focusable (`focus-visible:border-accent`): arrow keys move it,
  Delete switches it off, Enter switches a tray block on, and its `⋯`
  menu (hover-revealed under a mouse) does the same by tap. The weather
  dropped in without a place shows as a dashed `yellow` chip while the
  city search opens under the strip; picking a place saves both, and a
  line under the map shows the place with change and clear.
- Search-and-pick (the weather city search): a standard input; results as
  flat rows below it (`border-b border-divider`, `hover:bg-raised`), name in
  `text-bright`, detail in `text-muted`, coordinates `text-faint` tabular on
  the right. Picking saves at once; there is no separate save button.
- Typography utilities in `src/styles/index.css` (`@utility`): `text-label`
  so far; the rest of nord-dash's set (`text-nav`, `text-section`, ...) comes
  over with the widgets that use them. Use these instead of inline weights.
- Settings (`src/features/settings/SettingsModal.tsx`) is pages, not one long
  scroll: a `w-44` list on the left grouped as you, agents, dashboard
  (widgets, theme, calendars, markets, service keys) and instance, the open
  page on the right, `ModalFrame size="xl"` at a fixed
  height so switching pages does not resize it. On a phone the list is its
  own screen and a page opens with a back arrow in the title. A page is a
  `Section` (title, one-line purpose) with `Group`s inside. Panes open
  settings at the page they need (`initial`).
- Settings › access and an agent's page: copyable values (the MCP URL, a
  command, a new token's secret) are a `bg-raised border-faint` line with the value in
  `text-yellow` and a copy icon. A token's secret shows once in the same
  green-bordered box as a new invite link. Token rows show scope in
  `text-blue` (read only) or `text-yellow` (read + write); revoke asks once
  more in `text-red`. On settings › access a connected app's line starts with
  who it acts as: `as you` muted, or `as @owner/name` with the agent's handle
  in `text-ink`, since your agents' apps are listed there beside yours.
- The OAuth consent page (`src/worker/oauth.ts`) is served by the Worker and
  cannot load the app's stylesheet. It is one pane in the modal's shape
  (hairline border, rule under the title, footer on `bar`), with the nord
  theme's role values copied in under the same variable names. Its agent
  choices sit under an `aside` line (smaller, `muted`, a `divider` rule above)
  that says what an agent is for, below "you".
- `/device` (`src/features/device/DeviceScreen.tsx`) is the app's own
  route, under the statusline, so it has the app's theme. One centred pane
  with the login screen's header (`connect_a_box` in `text-blue` on a rule).
  The box's code is the largest thing on it, `text-2xl` spaced out; the
  warning about whose code it is sits in a `border-yellow/60 bg-yellow/10`
  box; the two kinds of token it makes are named in `text-blue` (read only)
  and `text-yellow` (read + write), as on token rows. Agents are a
  `Checkbox` list, paused ones unticked with a muted note. Approve is the
  only `border-accent` button; deny turns red on hover. Without a code it is
  one input and "continue".
- Scrollbars are standardized in `src/styles/index.css` (surface track, faint thumb,
  accent hover); no per-component overrides.

## The mark

The utility pole from Serial Experiments Lain, wires sagging off the right edge
(`src/ui/LogoMark.tsx`, `public/logo.svg`). Drawn on a 16-unit grid: use it at
16px or 32px only, where it is crisp. In the app it is `currentColor` (accent
in the statusline, where it and the "copland" wordmark are the home link);
`--mark-2` on a parent gives the wires a second tone. The favicons
(`public/favicon.svg`, `favicon.png`, `apple-touch-icon.png`) bake in the nord
bar and accent colours.
