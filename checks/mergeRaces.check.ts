/* ============================================================================
   The merge lock under contention (COPL-296): routes/mergeLock.ts.
   ----------------------------------------------------------------------------
   Run: npm run check. D1 runs one statement at a time, so two requests
   interleave between statements: `interleaved` runs another request's whole
   write right before the first statement matching `at` of the request under
   test, which has already read the line. Each case is a window that a write
   from a stale read used to fall through: a tidy deleting a hold taken over
   since, a run's end deleting a hold a new run of the same task took, a take
   jumping a task that joined the line meanwhile, a turn given to a task no
   longer first. Every write now says the state it is for, read at the write.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, Viewer } from "../src/domain/types.ts";
import type { MergeLock, MergeTake } from "../src/domain/mergeLock.ts";

const { postMergeLock, getMergeLock, tidyMergeLocks } = await import("../src/worker/routes/mergeLock.ts");
const { postClaim, postRunFinish } = await import("../src/worker/routes/runs.ts");
const { MERGE_LOCK_MAX_MS } = await import("../src/domain/mergeLock.ts");
const { Changes } = await import("../src/worker/live.ts");
const { asAccess } = await import("../src/worker/tokens.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name) VALUES ('dev', 'dev');
  INSERT INTO api_tokens (id, user_id, kind, name, scope, token_hash, client) VALUES ('tk', 'dev', 'personal', 'box', 'write', 'h', 'claude-code');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/app', 'sam', '2026-01-01T00:00:00.000Z');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('todo', 'b1', 'todo', 0, 'todo'), ('doing', 'b1', 'doing', 1, 'active'), ('done', 'b1', 'done', 2, 'done');
`);
for (let n = 1; n <= 12; n++) {
  db.prepare(`INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, created_by) VALUES (?, 'b1', ?, ?, 'todo', ?, 'story', 'sam')`).run(`s${n}`, n, `lane ${n}`, n);
  db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?, 'dev')`).run(`s${n}`);
}
const LIVE = { idFromName: (n: string) => n, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postClaim>[0];
const sam: Viewer["user"] = { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const as = (runId: string): Viewer => ({
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam, grants: [], workFrom: "members", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", runId } satisfies ApiAccess,
});
const startRun = (id: string) =>
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(id, `rh-${id}`);
const claim = async (runId: string, task: string, e = env) => {
  const viewer = as(runId);
  await asAccess(viewer.access!, () => postClaim(e, viewer, task, new Changes()));
};
const body = (b: object) => new Request("https://x.test/", { method: "POST", body: JSON.stringify(b) });
const take = async (runId: string, task: string, e = env): Promise<string> => {
  try {
    const viewer = as(runId);
    const r = (await (await asAccess(viewer.access!, () => postMergeLock(body({}), e, viewer, task, new Changes()))).json()) as MergeTake;
    return r.held ? "held" : `queued ${r.position}`;
  } catch (error) {
    const err = error as { status?: number; code?: string };
    return `${err.status} ${err.code ?? ""}`.trim();
  }
};
const finish = (runId: string, e = env) => postRunFinish(body({ status: "completed" }), e, as(runId), runId, new Changes());
const lock = async (): Promise<MergeLock | undefined> =>
  ((await (await getMergeLock(env, as("x"), "s1")).json()) as { locks: MergeLock[] }).locks.find((l) => l.repo === "sam/app");
const row = (task: string) =>
  db.prepare(`SELECT run_id, held_since, turn_since, queued_at FROM merge_turns WHERE task_id = ?`).get(task) as
    | { run_id: string | null; held_since: string | null; turn_since: string | null; queued_at: string }
    | undefined;
const clear = () => db.exec(`DELETE FROM merge_turns; DELETE FROM task_claims;`);
const killRun = (id: string) => {
  const long = new Date(Date.now() - 60 * 60_000).toISOString();
  db.prepare(`UPDATE runs SET last_seen_at = ? WHERE id = ?`).run(long, id);
  db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE run_id = ?`).run(long, id);
};

/* `before` runs right before the first statement of the request under test that matches `at`. */
const interleaved = (at: RegExp, before: () => Promise<unknown>) => {
  const base = d1(db);
  let fired = false;
  const cut = async () => {
    if (fired) return;
    fired = true;
    await before();
  };
  type S = ReturnType<D1Database["prepare"]> & { sql: string };
  const wrap = (s: S): S =>
    ({
      ...s,
      bind: (...a: unknown[]) => wrap(s.bind(...a) as S),
      run: async () => (at.test(s.sql) && (await cut()), s.run()),
      first: async () => (at.test(s.sql) && (await cut()), s.first()),
      all: async () => (at.test(s.sql) && (await cut()), s.all()),
    }) as S;
  return {
    DB: {
      prepare: (sql: string) => wrap(base.prepare(sql) as S),
      batch: async (stmts: S[]) => (stmts.some((s) => at.test(s.sql)) && (await cut()), base.batch(stmts)),
    },
    LIVE,
  } as unknown as typeof env;
};
const TAKE = /INSERT INTO merge_turns \(repo, task_id, user_id, run_id/;
const DROP_OR_TURN = /DELETE FROM merge_turns\s+WHERE repo = \?5|UPDATE merge_turns SET turn_since/;

for (const r of ["a1", "b1", "c1", "d1", "e1", "f1", "g1", "h1", "i1", "j1", "k1", "l1"]) startRun(r);

/* Two contenders for a free lock: one holds, the other is first in line. */
await claim("a1", "s1");
await claim("b1", "s2");
let inner = "";
const outer = await take("a1", "s1", interleaved(TAKE, async () => (inner = await take("b1", "s2"))));
t("two contenders: the one whose write lands first holds", inner === "held");
t("and the other, which read a free lock, is queued first in line", outer === "queued 1");
t("one holder stored", (db.prepare(`SELECT count(*) AS n FROM merge_turns WHERE held_since IS NOT NULL`).get() as { n: number }).n === 1);

/* A contender that read a free, empty line doesn't jump a task that joined it meanwhile. */
clear();
await claim("c1", "s3");
await claim("d1", "s4");
const early = new Date(Date.now() - 1000).toISOString();
const jumped = await take("c1", "s3", interleaved(TAKE, async () => {
  /* s4's take read the lock while it was still held, so it queued; its write lands now, with its earlier time. */
  db.prepare(`INSERT INTO merge_turns (repo, task_id, user_id, queued_at) VALUES ('sam/app', 's4', 'dev', ?)`).run(early);
}));
t("a contender doesn't jump a task that joined the line before it", jumped === "queued 2");
const fair = await lock();
t("the one that was first in line has its turn", fair?.holder === null && fair.queue[0]?.key === "BB-4" && !!fair.queue[0].turnSince);
t("and takes it", (await take("d1", "s4")) === "held");

/* Expiry concurrent with reacquisition: a tidy that read a dead run's hold doesn't delete the hold
   a new run of the same task took after the read. */
clear();
await claim("e1", "s5");
t("a run holds", (await take("e1", "s5")) === "held");
killRun("e1");
await claim("f1", "s5");
await tidyMergeLocks(
  interleaved(DROP_OR_TURN, async () => (inner = await take("f1", "s5"))).DB,
  new Changes(),
);
t("a new run of the task takes the hold over while the tidy is on its way", inner === "held");
t("the tidy that read the dead hold leaves the new one", row("s5")?.run_id === "f1" && row("s5")?.held_since !== null);
t("and the lock shows it held", (await lock())?.holder?.key === "BB-5");

/* The same with a renewal past the ceiling, someone waiting: the stale hold isn't renewed, and the
   waiting task's turn isn't lost to it. */
clear();
await claim("g1", "s6");
await claim("h1", "s7");
t("a run holds", (await take("g1", "s6")) === "held");
t("another waits", (await take("h1", "s7")) === "queued 1");
db.prepare(`UPDATE merge_turns SET held_since = ? WHERE task_id = 's6'`).run(new Date(Date.now() - MERGE_LOCK_MAX_MS - 60_000).toISOString());
t("taking again past the ceiling, with someone waiting, goes to the back", (await take("g1", "s6")) === "queued 2");
t("and the one waiting has its turn", (await lock())?.queue[0]?.key === "BB-7");

/* A run's end concurrent with a new run of the same task taking its hold: the end lets go of its own
   run's hold only, never the new one's. */
clear();
await claim("i1", "s8");
t("a run holds", (await take("i1", "s8")) === "held");
await finish(
  "i1",
  interleaved(/DELETE FROM merge_turns WHERE run_id/, async () => {
    await claim("j1", "s8");
    inner = await take("j1", "s8");
  }),
);
t("a new run takes the task's hold while the old run's end is on its way", inner === "held");
t("the old run's end leaves the new run's hold", row("s8")?.run_id === "j1" && row("s8")?.held_since !== null);

/* A turn isn't given to a task that is no longer first: a place ahead of it landed after the tidy read. */
clear();
await claim("k1", "s9");
await claim("l1", "s10");
t("a run holds", (await take("k1", "s9")) === "held");
t("another waits", (await take("l1", "s10")) === "queued 1");
killRun("k1");
const earlier = new Date(Date.parse(row("s10")!.queued_at) - 1000).toISOString();
await tidyMergeLocks(
  interleaved(DROP_OR_TURN, async () => {
    db.prepare(`INSERT INTO merge_turns (repo, task_id, user_id, queued_at) VALUES ('sam/app', 's11', 'dev', ?)`).run(earlier);
  }).DB,
  new Changes(),
);
t("the dead hold goes", row("s9") === undefined);
t("the turn isn't given to the task that read as first", row("s10")?.turn_since === null);
await tidyMergeLocks(env.DB, new Changes());
t("the next tidy gives it to the one first now", !!row("s11")?.turn_since && row("s10")?.turn_since === null);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} merge race checks passed`);
if (failed) process.exit(1);
