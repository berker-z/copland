/* ============================================================================
   Heavy drift tells the assignee and never makes a task review first
   (COPL-194): driftNotice in src/domain/github.ts and noticeDrift in
   src/worker/drift.ts.
   ----------------------------------------------------------------------------
   Run: npm run check. The rule is a pure function; the notice runs for real
   (checks/worker.ts) on the migrations in an in-memory node:sqlite, on a PR's
   rows as pullRows reads them. Main changing DRIFT_HEAVY of a PR's files puts
   one comment on its task, "via GitHub", which reaches its agent assignee's
   inbox; review_first stays as it was; the same overlap measured again says
   nothing more, and a new overlapping file says it again.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { Drift } from "../src/domain/github.ts";
import type { Comment, Viewer } from "../src/domain/types.ts";

const { DRIFT_HEAVY, driftNotice, driftStatus } = await import("../src/domain/github.ts");
const { Changes } = await import("../src/worker/live.ts");
const { noticeDrift, openPulls, pullRows } = await import("../src/worker/drift.ts");
const { upsertCode } = await import("../src/worker/routes/github.ts");
const { getComments, patchComment } = await import("../src/worker/routes/comments.ts");
const { participantsOf } = await import("../src/worker/repo/inbox.ts");
const person = (id: string): Viewer => ({ user: { id, kind: "person", email: `${id}@x.test`, handle: id, avatar: null, isAdmin: false, ownerId: null } });

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const drift = (o: Partial<Drift>): Drift => ({
  main: "m".repeat(40),
  base: "b".repeat(40),
  behind: 0,
  mainFiles: [],
  taskFiles: [],
  overlap: [],
  revalidated: false,
  ...o,
});
const heavy = ["a.ts", "b.ts", "c.ts"];

/* The rule. */
t("heavy is three files", DRIFT_HEAVY === 3);
t("light overlap says nothing", driftNotice(null, drift({ overlap: ["a.ts", "b.ts"] })) === null);
t("heavy overlap says so, naming the files", !!driftNotice(null, drift({ overlap: heavy }))?.includes("`c.ts`"));
t("it asks for a re-check, not a review", (() => {
  const text = driftNotice(null, drift({ overlap: heavy })) ?? "";
  return text.includes("Re-check before merging") && !/review first/i.test(text);
})());
t("re-checked for this main says nothing", driftNotice(null, drift({ overlap: heavy, revalidated: true })) === null);
t("the same overlap again says nothing", driftNotice(drift({ overlap: heavy }), drift({ overlap: heavy, main: "n".repeat(40) })) === null);
t("a new overlapping file says it again", driftNotice(drift({ overlap: heavy }), drift({ overlap: [...heavy, "d.ts"] })) !== null);
t("crossing into heavy says it", driftNotice(drift({ overlap: ["a.ts", "b.ts"] }), drift({ overlap: heavy })) !== null);

/* The notice, for real. */
const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('pat', 'pat@x.test', 'pat'), ('con', 'con@x.test', 'con');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam');
  INSERT INTO agents (user_id, name, work_from) VALUES ('dev', 'dev', 'owner');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b1', 'dev', 'editor'), ('b1', 'pat', 'editor'), ('b1', 'con', 'editor');
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('doing', 'b1', 'doing', 0, 'active');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t1', 'b1', 1, 'T', 'doing', 'sam');
  INSERT INTO task_assignees (task_id, user_id) VALUES ('t1', 'dev'), ('t1', 'pat');
  INSERT INTO board_repos (id, board_id, repo, connected_by, created_at) VALUES ('r1', 'b1', 'sam/x', 'con', '2026-10-26T00:00:00Z');
  INSERT INTO task_code (id, task_id, repo_id, kind, name, url, state, ref, head_sha, updated_at)
    VALUES ('c1', 't1', 'r1', 'pull', '7', 'https://github.com/sam/x/pull/7', 'open', 'closes', 'h', '2026-10-26T00:00:00Z');
`);
const env = { DB: d1(db) } as unknown as Parameters<typeof noticeDrift>[0];
const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const comments = () => count(`SELECT count(*) AS n FROM comments WHERE task_id = 't1'`);
const store = (d: Drift) => db.prepare(`UPDATE task_code SET drift = ?1 WHERE id = 'c1'`).run(JSON.stringify(d));
const measure = async (d: Drift) => {
  await noticeDrift(env, await pullRows(env.DB, "sam/x", 7), d, new Changes());
  store(d);
};

await measure(drift({ overlap: ["a.ts"] }));
t("light drift posts nothing", comments() === 0);
await measure(drift({ overlap: heavy }));
t("heavy drift posts one comment", comments() === 1);
t("it is Copland's drift notice, via GitHub", count(`SELECT count(*) AS n FROM comments WHERE kind = 'drift'`) === 1
  && count(`SELECT count(*) AS n FROM inbox_items WHERE via = 'GitHub'`) === 1);
t("it reaches the agent assignee's inbox", count(`SELECT count(*) AS n FROM inbox_items WHERE user_id = 'dev' AND task_id = 't1' AND read_at IS NULL`) === 1);
t("and nobody else's: not a person assignee, the creator or whoever connected the repo",
  count(`SELECT count(*) AS n FROM inbox_items WHERE user_id IN ('pat', 'sam', 'con')`) === 0);
const thread = (await (await getComments(env, person("sam"), "t1")).json()) as Comment[];
t("the thread shows it as copland's, folded as a drift notice", (() => {
  const c = thread[0];
  return c.kind === "drift" && c.authorHandle === "copland" && c.authorAvatar === null;
})());
t("whoever connected the repo doesn't take part in the task through it", !(await participantsOf(env.DB, "t1")).includes("con"));
t("nobody's history shows them commenting", count(`SELECT count(*) AS n FROM events WHERE kind = 'comment.added'`) === 0);
t("whoever connected the repo can't edit it as theirs", await patchComment(
  new Request("https://x.test/", { method: "PATCH", body: JSON.stringify({ text: "mine now" }) }), env, person("con"), thread[0].id, new Changes(),
).then(() => false, () => true));
t("heavy drift doesn't make the task review first", count(`SELECT review_first AS n FROM tasks WHERE id = 't1'`) === 0);
await measure(drift({ overlap: heavy, main: "n".repeat(40) }));
t("main moving elsewhere says nothing more", comments() === 1);
await measure(drift({ overlap: [...heavy, "d.ts"] }));
t("another file of the PR's changing says it again", comments() === 2);
db.exec(`UPDATE tasks SET completed_at = '2026-10-26T01:00:00Z' WHERE id = 't1'`);
await measure(drift({ overlap: [...heavy, "d.ts", "e.ts"] }));
t("a closed task hears nothing", comments() === 2);

/* The PR's target (COPL-271): only PRs into the default branch are measured; a stack's are no more. */
t("the status names the default branch it targets", driftStatus(drift({ overlap: heavy, into: "trunk" })).description.startsWith("trunk changed 3 files"));
t("drift kept before targets were kept says main", driftStatus(drift({ overlap: heavy })).description.startsWith("main changed"));

db.exec(`
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t2', 'b1', 2, 'T2', 'doing', 'sam'), ('t3', 'b1', 3, 'T3', 'doing', 'sam');
  INSERT INTO task_code (id, task_id, repo_id, kind, name, url, state, ref, head_sha, updated_at, base_ref) VALUES
    ('c2', 't2', 'r1', 'pull', '8', 'https://github.com/sam/x/pull/8', 'open', 'closes', 'h8', '2026-10-26T00:00:00Z', 'main'),
    ('c3', 't3', 'r1', 'pull', '9', 'https://github.com/sam/x/pull/9', 'draft', 'closes', 'h9', '2026-10-26T00:00:00Z', 'bb-2-second');
  UPDATE tasks SET completed_at = NULL WHERE id = 't1';
`);
const pulls = async () => (await openPulls(env.DB, "sam/x", "main")).map((p) => `${p.number}>${p.into}`).sort().join(",");
t("main moving re-measures PRs into main, and those whose target isn't known", (await pulls()) === "7>main,8>main");

const upsert = (task: string, name: string, baseRef: string | null) =>
  upsertCode(
    env,
    { taskId: task, repoId: "r1", kind: "pull", name, title: "x", url: "https://x.test", state: "open", ref: "closes", headSha: "h", baseRef },
    "2026-12-14T00:00:00Z",
  ).run();
const code = (id: string) =>
  db.prepare(`SELECT base_ref, base_sha FROM task_code WHERE id = ?`).get(id) as { base_ref: string | null; base_sha: string | null };
db.exec(`UPDATE task_code SET base_sha = 'old'`);
await upsert("t1", "7", "main");
t("a PR stored before targets were kept learns its target and keeps its base", code("c1").base_ref === "main" && code("c1").base_sha === "old");
await upsert("t3", "9", "main");
t("retargeted onto main, it is measured with the rest", code("c3").base_ref === "main" && (await pulls()) === "7>main,8>main,9>main");

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} drift checks passed`);
if (failed) process.exit(1);
