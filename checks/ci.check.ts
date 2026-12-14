/* ============================================================================
   CI on a task's code (COPL-269): onCi and upsertCode in
   src/worker/routes/github.ts.
   ----------------------------------------------------------------------------
   Run: npm run check. The statements run on the migrations in an in-memory
   node:sqlite (checks/worker.ts). A report lands only on code whose head is
   its commit; a cancelled run says nothing; a report that started before the
   one recorded changes nothing, so a superseded run's late failure can't turn
   a green commit red; a failure from a check that started later still does.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { onCi, upsertCode } = await import("../src/worker/routes/github.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('doing', 'b1', 'doing', 0, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t1', 'b1', 1, 'a', 'doing', 'sam');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/repo', 'sam', '2026-12-14T00:00:00Z');
`);
const env = { DB: d1(db) } as unknown as Parameters<typeof onCi>[0];
const NOW = "2026-12-14T09:00:00Z";

/** The PR's head moves to sha (or is opened on it). */
async function head(sha: string) {
  await upsertCode(
    env,
    { taskId: "t1", repoId: "r1", kind: "pull", name: "7", title: "BB-1", url: "https://x.test/7", state: "open", ref: "closes", headSha: sha },
    NOW,
  ).run();
}
const ci = () => (db.prepare(`SELECT ci FROM task_code WHERE task_id = 't1'`).get() as { ci: string | null }).ci;
const report = (sha: string, raw: string, at: string | null) => onCi(env, "r1", sha, raw, at, NOW);

/* The failing case from PR 121: a cancelled suite completes around a green one on the same commit. */
await head("aaa");
await report("aaa", "success", "2026-12-14T08:42:52Z");
t("a green suite turns the PR green", ci() === "success");
t("a cancelled suite says nothing and touches no task", (await report("aaa", "cancelled", "2026-12-14T08:42:21Z")).length === 0 && ci() === "success");

/* A superseded run's failure arriving after the newer run's success. */
await report("aaa", "failure", "2026-12-14T08:42:21Z");
t("a failure from a run that started before the recorded success changes nothing", ci() === "success");
await report("aaa", "pending", "2026-12-14T08:40:00Z");
t("nor does an older pending status", ci() === "success");

/* Another check, started later, that fails is still red, and stays red. */
await report("aaa", "failure", "2026-12-14T08:43:00Z");
t("a failure that started later turns it red", ci() === "failure");
await report("aaa", "success", "2026-12-14T08:44:00Z");
t("and a later green check doesn't hide it", ci() === "failure");

/* A new head forgets the old CI, and a report on the old head touches nothing. */
await head("bbb");
t("a new head forgets the old CI", ci() === null);
await report("bbb", "success", "2026-12-14T08:50:00Z");
t("the new head's green shows", ci() === "success");
t("a failure on the old head touches no task", (await report("aaa", "failure", "2026-12-14T08:55:00Z")).length === 0 && ci() === "success");
await head("bbb");
t("the same head again keeps its CI", ci() === "success");

/* Without a time (an older payload) the latest report wins, as before. */
await head("ccc");
await report("ccc", "pending", null);
await report("ccc", "success", null);
t("reports without a time: the latest wins", ci() === "success");

/* --------------------------------------------------------------- report -- */

const failed = cases.filter(([, pass]) => !pass);
for (const [name, pass] of cases) if (!pass) console.error(`FAIL ${name}`);
console.log(`${cases.length - failed.length}/${cases.length} CI checks passed`);
if (failed.length) process.exit(1);
