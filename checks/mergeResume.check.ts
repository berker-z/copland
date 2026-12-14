/* ============================================================================
   A queued merge comes back by itself (COPL-293): routes/mergeLock.ts
   tidyMergeLocks, routes/work.ts getReady, domain/eligibility.ts merge_due.
   ----------------------------------------------------------------------------
   Run: npm run check. The routes run for real (checks/worker.ts) on the
   migrations in node:sqlite. A lane queues for the merge lock and hands
   off; its daemon lets the job go. Then nobody writes the lock again: its
   holder's run dies. The cron's tidy drops the dead holder and tells the
   queued lane its turn has come, and from then GET /api/tasks/ready offers
   it as a continuation (`resume`), to whichever box of its agent asks,
   until a run claims it; two runs that both heard can't both have it.
   Places whose task closed, was deleted or was given to someone else go at
   the next tidy, held or waiting, and never stand in anyone's way.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { ApiAccess, ReadyTask, Viewer } from "../src/domain/types.ts";
import type { MergeTake } from "../src/domain/mergeLock.ts";

const { postMergeLock, tidyMergeLocks } = await import("../src/worker/routes/mergeLock.ts");
const { postClaim, postRunFinish } = await import("../src/worker/routes/runs.ts");
const { getReady } = await import("../src/worker/routes/work.ts");
const { sweepStranded, STRANDED_MS } = await import("../src/worker/deadRuns.ts");
const { MERGE_TURN_MS } = await import("../src/domain/mergeLock.ts");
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
let n = 0;
const story = (id: string) => {
  db.prepare(`INSERT INTO tasks (id, board_id, number, title, stage_id, rank, level, created_by) VALUES (?, 'b1', ?, ?, 'todo', ?, 'story', 'sam')`).run(
    id,
    ++n,
    id,
    n,
  );
  db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES (?, 'dev')`).run(id);
};
const LIVE = { idFromName: (x: string) => x, get: () => ({ broadcast: async () => {} }) };
const env = { DB: d1(db), LIVE } as unknown as Parameters<typeof postClaim>[0];
const sam: Viewer["user"] = { id: "sam", kind: "person", email: null, handle: "sam", avatar: null, isAdmin: false, ownerId: null };
const as = (runId: string | null): Viewer => ({
  user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
  agent: { owner: sam, grants: [], workFrom: "members", description: "" },
  access: { tokenId: "tk", kind: "personal", scope: "write", via: "Claude Code", runId } satisfies ApiAccess,
});
const startRun = (id: string) =>
  db.prepare(`INSERT INTO runs (id, user_id, token_id, token_hash, client) VALUES (?, 'dev', 'tk', ?, 'claude-code')`).run(id, `rh-${id}`);
const claim = async (runId: string, task: string): Promise<string> => {
  const viewer = as(runId);
  try {
    await asAccess(viewer.access!, () => postClaim(env, viewer, task, new Changes()));
    return "claimed";
  } catch (error) {
    return `${(error as { status?: number }).status} ${(error as { code?: string }).code ?? ""}`.trim();
  }
};
const body = (b: object) => new Request("https://x.test/", { method: "POST", body: JSON.stringify(b) });
const take = async (runId: string, task: string) => {
  const viewer = as(runId);
  const r = (await (await asAccess(viewer.access!, () => postMergeLock(body({}), env, viewer, task, new Changes()))).json()) as MergeTake;
  return r.held ? "held" : `queued ${r.position}`;
};
const ready = async () => ((await (await getReady(env, as(null))).json()) as { tasks: ReadyTask[] }).tasks;
const offered = async (id: string) => (await ready()).find((r) => r.id === id);
const stage = (id: string) => (db.prepare(`SELECT stage_id FROM tasks WHERE id = ?`).get(id) as { stage_id: string }).stage_id;
const places = () => (db.prepare(`SELECT task_id FROM merge_turns ORDER BY queued_at, task_id`).all() as Array<{ task_id: string }>).map((r) => r.task_id).join();
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/* Two lanes: one holds the lock, the other queues behind it and hands off. */
story("s1");
story("s2");
for (const r of ["ra", "rb"]) startRun(r);
await claim("ra", "s1");
await claim("rb", "s2");
t("the first lane holds the lock", (await take("ra", "s1")) === "held");
t("the second queues", (await take("rb", "s2")) === "queued 1");
await postRunFinish(body({ status: "completed", handoff: true }), env, as("rb"), "rb", new Changes());
t("the queued lane hands off: its story stays in doing, its place kept", stage("s2") === "doing" && places().includes("s2"));
t("while it waits its turn, it isn't offered", !(await offered("s2")));
const swept = await sweepStranded(env, new Changes(), new Date(Date.now() + 2 * STRANDED_MS));
t("nor put back by the stranded sweep", !swept.length && stage("s2") === "doing");

/* The holder's run dies, and nobody writes the lock again. */
db.prepare(`UPDATE runs SET last_seen_at = ? WHERE id = 'ra'`).run(ago(60 * 60_000));
db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE run_id = 'ra'`).run(ago(30 * 60_000));
t("with no tidy, nothing has told it yet", !(await offered("s2")));
const heard = new Changes();
await tidyMergeLocks(env.DB, heard);
const turn = db.prepare(`SELECT turn_since FROM merge_turns WHERE task_id = 's2'`).get() as { turn_since: string | null } | undefined;
t("the cron's tidy drops the dead holder", !places().includes("s1"));
t("and tells the queued lane its turn has come", !!turn?.turn_since);
t("announced on its board, which wakes its daemon", [...heard.events(null).values()].flat().some((e) => ((e as { tasks?: string[] }).tasks ?? []).includes("s2")));
const back = await offered("s2");
t("now the ready list offers it, as a continuation", back?.resume === true);
t("todo work is offered as before, not as a continuation", (await ready()).every((r) => r.id === "s2" || !r.resume));
t("a tidy again changes nothing", (await tidyMergeLocks(env.DB, new Changes()), !!(await offered("s2"))));

/* Two boxes heard at once: one claim wins, and the continuation is that run's. */
for (const r of ["rc", "rd"]) startRun(r);
const [one, two] = await Promise.all([claim("rc", "s2"), claim("rd", "s2")]);
t("of two runs claiming it together, one gets it", [one, two].sort().join() === "409 claimed,claimed");
t("and it isn't offered while that run is on it", !(await offered("s2")));
const winner = one === "claimed" ? "rc" : "rd";
t("the winner takes the lock its turn gave it", (await take(winner, "s2")) === "held");

/* A turn that came and went untaken: the place goes, and the work is abandoned for the sweep, its branch untouched. */
story("s3");
startRun("re");
await claim("re", "s3");
t("a third queues", (await take("re", "s3")) === "queued 1");
await postRunFinish(body({ status: "completed", handoff: true }), env, as("re"), "re", new Changes());
db.prepare(`UPDATE merge_turns SET turn_since = ? WHERE task_id = 's3'`).run(ago(MERGE_TURN_MS + 60_000));
t("its turn came and went: not offered", !(await offered("s3")));
await tidyMergeLocks(env.DB, new Changes());
t("the tidy drops the lost place", !places().includes("s3"));
db.prepare(`UPDATE tasks SET updated_at = ? WHERE id = 's3'`).run(ago(2 * STRANDED_MS));
db.prepare(`UPDATE task_claims SET claimed_until = ? WHERE task_id = 's3'`).run(ago(2 * STRANDED_MS));
const recovered = await sweepStranded(env, new Changes());
t("and the sweep puts the lane back in todo, to carry on from its branch and handoff", recovered.includes("BB-3") && stage("s3") === "todo");

/* Places whose task is gone: closed, deleted, reassigned. Each goes, and the one behind them gets its turn. */
for (const id of ["g1", "g2", "g3", "g4"]) story(id);
for (const r of ["r1", "r2", "r3", "r4"]) startRun(r);
await claim("r1", "g1");
await claim("r2", "g2");
await claim("r3", "g3");
await claim("r4", "g4");
await postRunFinish(body({ status: "completed" }), env, as(winner), winner, new Changes());
t("a closed lane holds", (await take("r1", "g1")) === "held");
await take("r2", "g2");
await take("r3", "g3");
await take("r4", "g4");
db.prepare(`UPDATE tasks SET stage_id = 'done', completed_at = ? WHERE id = 'g1'`).run(ago(0));
db.prepare(`UPDATE tasks SET deleted_at = ? WHERE id = 'g2'`).run(ago(0));
db.prepare(`DELETE FROM task_assignees WHERE task_id = 'g3'`).run();
db.prepare(`INSERT INTO task_assignees (task_id, user_id) VALUES ('g3', 'sam')`).run();
await tidyMergeLocks(env.DB, new Changes());
t("a closed holder, a deleted and a reassigned place go at the next tidy", !/g1|g2|g3/.test(places()));
const g4 = db.prepare(`SELECT turn_since FROM merge_turns WHERE task_id = 'g4'`).get() as { turn_since: string | null } | undefined;
t("and the one behind them hears its turn", !!g4?.turn_since);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} merge continuation checks passed`);
if (failed) process.exit(1);
