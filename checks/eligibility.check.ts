/* ============================================================================
   Why an open task is waiting, decided once (domain/eligibility.ts,
   worker/repo/eligibility.ts, COPL-291).
   ----------------------------------------------------------------------------
   Run: npm run check. Each case is a task's durable state (its stage, level,
   claim, merge place, lane, dependencies, children, review policy and PRs),
   built as rows on the migrations in node:sqlite. The SQL disposition and
   the pure one must agree on every case, and the named cases must come out
   as the table says. After the named ones, every combination of the facts
   that matter is built too, so the two can't drift on one nobody thought of.
   Then GET /api/tasks/ready is held to the rule: it offers exactly the ready
   tasks of the caller's, on boards it is on.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { disposition } = await import("../src/domain/eligibility.ts");
const { dispositionSql } = await import("../src/worker/repo/eligibility.ts");
const { getReady } = await import("../src/worker/routes/work.ts");
type Facts = import("../src/domain/eligibility.ts").EligibilityFacts;
type Disposition = import("../src/domain/eligibility.ts").Disposition;

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('gh', 'G', 'GG', 'sam'), ('plain', 'P', 'PP', 'sam'), ('away', 'A', 'AA', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('gh', 'sam', 'owner'), ('gh', 'dev', 'editor'),
    ('plain', 'sam', 'owner'), ('plain', 'dev', 'editor'), ('away', 'sam', 'owner');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'gh', 'sam/code', 'sam', '2026-01-01');
`);
const CATEGORIES = ["backlog", "todo", "active", "blocked", "done", "cancelled"] as const;
for (const b of ["gh", "plain", "away"]) {
  CATEGORIES.forEach((c, i) =>
    db.prepare(`INSERT INTO stages (id, board_id, name, position, category) VALUES (?, ?, ?, ?, ?)`).run(`${b}-${c}`, b, c, i, c),
  );
}

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
let n = 0;
function task(board: string, category: string, opts: { level?: string; parent?: string; who?: string[]; closed?: boolean; review?: boolean } = {}) {
  const id = `t${++n}`;
  db.prepare(
    `INSERT INTO tasks (id, board_id, number, title, stage_id, parent_id, level, review_first, completed_at, created_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sam', ?)`,
  ).run(id, board, n, id, `${board}-${category}`, opts.parent ?? null, opts.level ?? "task", opts.review ? 1 : 0, opts.closed ? iso(0) : null, iso(0));
  for (const u of opts.who ?? ["dev"]) db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?, ?)`).run(id, u);
  return id;
}
function run(live: boolean) {
  const id = `run${++n}`;
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client, status, last_seen_at) VALUES (?, 'dev', 'tk', ?, 'claude-code', ?, ?)`).run(
    id,
    `h-${id}`,
    live ? "running" : "failed",
    live ? iso(0) : iso(60 * 60_000),
  );
  return id;
}
function claim(taskId: string, live: boolean) {
  db.prepare(`INSERT INTO task_claims (task_id, run_id, user_id, claimed_until) VALUES (?, ?, 'dev', ?)`).run(taskId, run(live), live ? iso(-5 * 60_000) : iso(30 * 60_000));
}
type Place = "stands" | "held" | "due" | "dead-holder" | "long-held" | "turn-gone";
function place(taskId: string, how: Place) {
  const row = { held: null as string | null, run: null as string | null, turn: null as string | null };
  if (how === "held") Object.assign(row, { held: iso(60_000), run: run(true) });
  if (how === "dead-holder") Object.assign(row, { held: iso(60_000), run: run(false) });
  if (how === "long-held") Object.assign(row, { held: iso(45 * 60_000), run: run(true) });
  if (how === "due") row.turn = iso(60_000);
  if (how === "turn-gone") row.turn = iso(20 * 60_000);
  db.prepare(`INSERT INTO merge_turns (repo, task_id, user_id, run_id, queued_at, held_since, turn_since) VALUES (?, ?, 'dev', ?, ?, ?, ?)`).run(
    `sam/code-${n}`,
    taskId,
    row.run,
    iso(2 * 60_000),
    row.held,
    row.turn,
  );
}
function pull(taskId: string, state: string) {
  db.prepare(`INSERT INTO task_code (id, task_id, repo_id, kind, name, url, state, ref, updated_at) VALUES (?, ?, 'r1', 'pull', ?, 'u', ?, 'closes', ?)`).run(
    `pr${++n}`,
    taskId,
    `#${n}`,
    state,
    iso(0),
  );
}

const BASE: Facts = {
  closed: false,
  category: "todo",
  level: "task",
  liveClaim: false,
  merge: "none",
  inLane: false,
  openDependency: false,
  childBlocked: false,
  childActive: false,
  childRunning: false,
  reviewHeld: false,
  pulls: "none",
  github: true,
};

/** The rows for these facts; `noise` adds rows that must not count (stale places, closed dependencies, a lapsed claim...). */
function build(f: Facts, noise = false): string {
  const board = f.github ? "gh" : "plain";
  let parent: string | undefined;
  if (f.inLane) parent = task(board, "active", { level: "story" });
  else if (noise) parent = task(board, "active", { level: "story", who: ["sam"] });
  const id = task(board, f.category ?? "todo", { level: f.level, parent, closed: f.closed, review: f.reviewHeld && f.level !== "story" });
  if (f.liveClaim) claim(id, true);
  else if (noise) claim(id, false);
  if (f.merge === "stands") place(id, n % 2 ? "stands" : "held");
  else if (f.merge === "due") place(id, "due");
  else if (noise) place(id, (["dead-holder", "long-held", "turn-gone"] as const)[n % 3]);
  if (f.openDependency) db.prepare(`INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)`).run(id, task(board, "todo"));
  if (noise) db.prepare(`INSERT INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)`).run(id, task(board, "done", { closed: true }));
  if (f.childBlocked) task(board, "blocked", { parent: id });
  if (f.childActive) {
    const child = task(board, "active", { parent: id });
    if (f.childRunning) claim(child, true);
  }
  if (noise) task(board, "done", { parent: id, closed: true, review: true });
  if (f.reviewHeld && f.level === "story") task(board, "todo", { parent: id, review: true });
  if (f.pulls === "open") pull(id, n % 2 ? "open" : "draft");
  if (f.pulls === "closed") pull(id, "closed");
  if (noise) pull(id, "merged");
  return id;
}

const sqlOf = (id: string): Disposition =>
  (
    db.prepare(`SELECT (${dispositionSql("?1")}) AS d FROM tasks t LEFT JOIN stages s ON s.id = t.stage_id WHERE t.id = ?2`).get("dev", id) as {
      d: Disposition;
    }
  ).d;

/* The named cases: the combinations that mean something. */
const table: Array<[string, Partial<Facts>, Disposition]> = [
  ["a task in todo with nothing in its way is ready", {}, "ready"],
  ["a story in todo is ready: it runs as a lane", { level: "story" }, "ready"],
  ["an epic in todo is ready: it is led", { level: "epic" }, "ready"],
  ["done is closed", { category: "done" }, "closed"],
  ["cancelled is closed", { category: "cancelled" }, "closed"],
  ["completed is closed whatever its stage", { closed: true, category: "active" }, "closed"],
  ["a milestone is not work", { level: "milestone" }, "not_work"],
  ["backlog is parked, even with a claim", { category: "backlog", liveClaim: true }, "parked"],
  ["blocked waits on a person: retries spent end here too", { category: "blocked" }, "waiting_person"],
  ["a live claim is running", { category: "active", liveClaim: true }, "running"],
  ["a live claim in todo is running too: nobody else starts it", { liveClaim: true }, "running"],
  ["a lane queued for its merge turn waits for the merge", { category: "active", level: "story", merge: "stands" }, "waiting_merge"],
  ["a queued lane whose turn came is a runnable continuation", { category: "active", level: "story", merge: "due" }, "merge_due"],
  ["a running holder is running, not waiting", { category: "active", liveClaim: true, merge: "stands" }, "running"],
  ["a story's task is its lane's, in todo", { inLane: true }, "lane"],
  ["a story's task pushed and left active is its lane's, never abandoned", { inLane: true, category: "active" }, "lane"],
  ["a lane's task waiting on its sibling waits on it, never run alone", { inLane: true, openDependency: true }, "waiting_dependency"],
  ["an open dependency waits", { openDependency: true }, "waiting_dependency"],
  ["an epic active with a child under way follows it", { category: "active", level: "epic", childActive: true }, "rollup"],
  ["a parent with a blocked child follows it", { category: "active", level: "epic", childBlocked: true }, "rollup"],
  ["a story with a blocked task follows it", { category: "active", level: "story", childBlocked: true }, "rollup"],
  ["a story with a task a run is on follows it", { category: "active", level: "story", childActive: true, childRunning: true }, "rollup"],
  ["a story whose run died with its tasks pushed is abandoned", { category: "active", level: "story", childActive: true }, "abandoned"],
  ["an active leaf nobody is on is abandoned", { category: "active" }, "abandoned"],
  ["review-first with an open PR waits for review", { category: "active", reviewHeld: true, pulls: "open" }, "waiting_review"],
  ["a story held for review by a task, its PR open, waits for review", { category: "active", level: "story", reviewHeld: true, pulls: "open", childActive: true }, "waiting_review"],
  ["review-first with every PR closed unmerged waits on a person", { category: "active", reviewHeld: true, pulls: "closed" }, "waiting_person"],
  ["review-first on GitHub with no PR yet: its run died first, abandoned", { category: "active", reviewHeld: true }, "abandoned"],
  ["review-first with no GitHub on the board waits for review", { category: "active", reviewHeld: true, github: false }, "waiting_review"],
  ["review-first back in todo is ready: a person sent it back", { reviewHeld: true, pulls: "closed" }, "ready"],
  ["an open PR without review-first doesn't hold active work", { category: "active", pulls: "open" }, "abandoned"],
];
for (const [name, partial, want] of table) {
  const f = { ...BASE, ...partial };
  const id = build(f);
  const pure = disposition(f);
  const sql = sqlOf(id);
  t(name, pure === want && sql === want);
  if (pure !== want || sql !== want) console.error(`  ${name}: want ${want}, pure ${pure}, sql ${sql}`);
}

/* Rows that must not count: a lapsed claim, a stale merge place, a closed dependency, a closed child, a merged PR, a story someone else holds. */
for (const [name, partial, want] of [
  ["noise leaves a todo task ready", {}, "ready"],
  ["noise leaves an active leaf abandoned: a stale merge place doesn't keep it", { category: "active" }, "abandoned"],
] as Array<[string, Partial<Facts>, Disposition]>) {
  const id = build({ ...BASE, ...partial }, true);
  t(name, sqlOf(id) === want);
}

/* GET /api/tasks/ready offers exactly the caller's ready tasks on boards it is on. */
{
  const env = { DB: d1(db) } as unknown as Parameters<typeof getReady>[0];
  const viewer = { user: { id: "dev" } } as Parameters<typeof getReady>[1];
  const away = task("away", "todo");
  const others = task("gh", "todo", { who: ["sam"] });
  const { tasks } = (await (await getReady(env, viewer)).json()) as { tasks: Array<{ id: string; resume: boolean }> };
  const offered = new Set(tasks.map((r) => r.id));
  const { results } = (await env.DB.prepare(
    `SELECT t.id, (${dispositionSql("?1")}) AS d FROM tasks t JOIN stages s ON s.id = t.stage_id
       JOIN task_assignees a ON a.task_id = t.id AND a.user_id = ?1 WHERE t.board_id IN ('gh', 'plain')
`,
  )
    .bind("dev")
    .all<{ id: string; d: string }>()) as { results: Array<{ id: string; d: string }> };
  const ready = results.filter((r) => r.d === "ready" || r.d === "merge_due").map((r) => r.id);
  t("ready offers every ready task, and every merge continuation", ready.length > 0 && ready.length < 50 && ready.every((id) => offered.has(id)));
  t("and nothing else", tasks.every((r) => sqlOf(r.id) === "ready" || sqlOf(r.id) === "merge_due"));
  t("a continuation says it resumes, ready work doesn't", tasks.length > 0 && tasks.every((r) => r.resume === (sqlOf(r.id) === "merge_due")) && tasks.some((r) => r.resume));
  t("nor a task on a board the agent isn't on, nor someone else's", !offered.has(away) && !offered.has(others));
}

/* Every combination of the facts that matter, each with and without the noise. */
{
  let mismatched = 0;
  let total = 0;
  const levels = ["task", "story", "epic", "milestone"] as const;
  const merges = ["none", "stands", "due"] as const;
  const pulls = ["none", "open", "closed"] as const;
  const bools = [false, true];
  for (const category of CATEGORIES)
    for (const level of levels)
      for (const liveClaim of bools)
        for (const merge of merges)
          for (const inLane of bools)
            for (const openDependency of bools)
              for (const kids of [0, 1, 2, 3])
                for (const reviewHeld of bools)
                  for (const pr of pulls)
                    for (const github of bools) {
                      /* Only where the later rules are reached are the rest worth building. */
                      const f: Facts = {
                        closed: false,
                        category,
                        level,
                        liveClaim,
                        merge,
                        inLane,
                        openDependency,
                        childBlocked: kids === 1,
                        childActive: kids >= 2,
                        childRunning: kids === 3,
                        reviewHeld,
                        pulls: pr,
                        github,
                      };
                      const early = ["closed", "not_work", "parked", "waiting_person", "running"].includes(disposition(f));
                      if (early && (merge !== "none" || inLane || openDependency || kids || reviewHeld || pr !== "none" || !github)) continue;
                      if (category !== "active" && (reviewHeld || pr !== "none" || !github)) continue;
                      total++;
                      const id = build(f, total % 2 === 0);
                      if (sqlOf(id) !== disposition(f)) {
                        if (mismatched++ < 5) console.error(`  differ on ${JSON.stringify(f)}: pure ${disposition(f)}, sql ${sqlOf(id)}`);
                      }
                    }
  t(`the SQL and the pure rule agree on all ${total} combinations`, mismatched === 0);
}

/* Paged (COPL-294): with more ready work than a page holds, `after` walks the rest, each task once. */
{
  const env = { DB: d1(db) } as unknown as Parameters<typeof getReady>[0];
  const viewer = { user: { id: "dev" } } as Parameters<typeof getReady>[1];
  const seen: string[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const url = new URL(`https://x.test/api/tasks/ready${after ? `?after=${encodeURIComponent(after)}` : ""}`);
    const page = (await (await getReady(env, viewer, url)).json()) as { tasks: Array<{ id: string }>; next: string | null };
    seen.push(...page.tasks.map((r) => r.id));
    after = page.next;
    pages++;
  } while (after && pages < 1000);
  const { results } = (await env.DB.prepare(
    `SELECT t.id, (${dispositionSql("?1")}) AS d FROM tasks t JOIN stages s ON s.id = t.stage_id
       JOIN task_assignees a ON a.task_id = t.id AND a.user_id = ?1 WHERE t.board_id IN ('gh', 'plain')`,
  )
    .bind("dev")
    .all<{ id: string; d: string }>()) as { results: Array<{ id: string; d: string }> };
  const want = results.filter((r) => (r.d === "ready" || r.d === "merge_due") && r.id).map((r) => r.id);
  t(`more ready work than a page: ${pages} pages, each task once`, pages > 1 && new Set(seen).size === seen.length);
  t("and every ready task on one of them", want.length === seen.length && want.every((id) => seen.includes(id)));
}

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) {
    failed++;
    console.error(`FAIL ${name}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} eligibility checks passed`);
if (failed) process.exit(1);
