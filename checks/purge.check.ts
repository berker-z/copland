/* ============================================================================
   The purge (src/worker/purge.ts, COPL-113).
   ----------------------------------------------------------------------------
   Run: npm run check. The real migrations on node:sqlite, foreign keys on as
   in D1, and a bucket that records what it deletes. A task deleted just
   outside 30 days goes with its comments, inbox items, events and the R2
   files of its attachments and its comments' images; one just inside stays,
   as does a live task. A board archived just outside 30 days goes with its
   tasks, stages, members and docs, files included; one just inside stays.
   Files go before rows, so a failing bucket leaves the rows for the next
   tick. A tick takes at most its batch.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import { PURGE_AFTER_MS, PURGE_TASKS, purge, type Files } from "../src/worker/purge.ts";

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const NOW = new Date("2026-12-14T12:00:00.000Z");
const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const outside = at(PURGE_AFTER_MS + MIN);
const inside = at(PURGE_AFTER_MS - MIN);

const db = sqlite();
const run = (sql: string, ...args: Array<string | number | null>) => db.prepare(sql).run(...args);
const has = (table: string, column: string, value: string) => !!db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?`).get(value);

db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam');
  INSERT INTO boards (id, name, key, created_by) VALUES ('live', 'Live', 'LV', 'sam'), ('old', 'Old', 'OLD', 'sam'), ('recent', 'Recent', 'REC', 'sam');
  INSERT INTO board_members (board_id, user_id, role) VALUES ('live', 'sam', 'owner'), ('old', 'sam', 'owner'), ('recent', 'sam', 'owner');
  INSERT INTO stages (id, board_id, name, position, category) VALUES
    ('s-live', 'live', 'todo', 0, 'todo'), ('s-old', 'old', 'todo', 0, 'todo'), ('s-recent', 'recent', 'todo', 0, 'todo');
`);
run(`UPDATE boards SET archived_at = ? WHERE id = 'old'`, outside);
run(`UPDATE boards SET archived_at = ? WHERE id = 'recent'`, inside);

let n = 0;
function task(id: string, board: string, deleted: string | null = null) {
  run(
    `INSERT INTO tasks (id, board_id, number, title, stage_id, created_by, deleted_at) VALUES (?, ?, ?, ?, ?, 'sam', ?)`,
    id,
    board,
    ++n,
    id,
    `s-${board}`,
    deleted,
  );
}
/** A task's file in R2, and a comment on it with an image of its own. */
function files(taskId: string) {
  run(`INSERT INTO attachments (id, task_id, name, kind, key, added_by) VALUES (?, ?, 'spec', 'file', ?, 'sam')`, `a-${taskId}`, taskId, `attachments/${taskId}`);
  run(`INSERT INTO attachments (id, task_id, name, kind, url, added_by) VALUES (?, ?, 'link', 'link', 'https://x.test', 'sam')`, `l-${taskId}`, taskId);
  run(`INSERT INTO comments (id, task_id, author_id, text) VALUES (?, ?, 'sam', 'look')`, `c-${taskId}`, taskId);
  run(
    `INSERT INTO attachments (id, task_id, comment_id, name, kind, key, added_by) VALUES (?, ?, ?, 'shot.png', 'image', ?, 'sam')`,
    `i-${taskId}`,
    taskId,
    `c-${taskId}`,
    `attachments/${taskId}-shot`,
  );
  run(`INSERT INTO inbox_items (id, user_id, kind, task_id, board_id, actor_id) VALUES (?, 'sam', 'commented', ?, (SELECT board_id FROM tasks WHERE id = ?), 'sam')`, `n-${taskId}`, taskId, taskId);
  run(`INSERT INTO events (id, board_id, task_id, actor_id, kind) VALUES (?, (SELECT board_id FROM tasks WHERE id = ?), ?, 'sam', 'task.created')`, `e-${taskId}`, taskId, taskId);
}

task("gone", "live", outside);
task("kept-deleted", "live", inside);
task("alive", "live");
task("on-old", "old");
task("on-recent", "recent");
for (const id of ["gone", "kept-deleted", "alive", "on-old", "on-recent"]) files(id);
run(`INSERT INTO board_docs (id, board_id, name, mime, size, key, added_by) VALUES ('d-old', 'old', 'spec.md', 'text/markdown', 1, 'docs/old', 'sam')`);
run(`INSERT INTO board_docs (id, board_id, name, mime, size, key, added_by) VALUES ('d-recent', 'recent', 'spec.md', 'text/markdown', 1, 'docs/recent', 'sam')`);

/** A bucket that records each key it deletes, and whether its row was still there when it did. */
function bucket(fail = false) {
  const deleted: string[] = [];
  let rowsFirst = true;
  const files: Files = {
    delete: async (keys: string | string[]) => {
      if (fail) throw new Error("R2 is down");
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        deleted.push(key);
        const row = db.prepare(`SELECT 1 FROM attachments WHERE key = ? UNION ALL SELECT 1 FROM board_docs WHERE key = ?`).get(key, key);
        if (!row) rowsFirst = false;
      }
    },
  };
  return { files, deleted, rowsStillThere: () => rowsFirst };
}

/* R2 failing: nothing is deleted, so the next tick tries again. */
{
  const broken = bucket(true);
  let threw = false;
  try {
    await purge(d1(db), broken.files, NOW);
  } catch {
    threw = true;
  }
  t("a failing bucket stops the purge", threw);
  t("and leaves the rows, files and all, for the next tick", has("tasks", "id", "gone") && has("attachments", "key", "attachments/gone"));
}

const r2 = bucket();
const purged = await purge(d1(db), r2.files, NOW);

t("a task deleted just outside 30 days goes", !has("tasks", "id", "gone"));
t("with its comments, inbox items and events", !has("comments", "id", "c-gone") && !has("inbox_items", "id", "n-gone") && !has("events", "id", "e-gone"));
t("its file and its comment's image go from R2", r2.deleted.includes("attachments/gone") && r2.deleted.includes("attachments/gone-shot"));
t("a link attachment has no file to delete", r2.deleted.every((k) => k !== null && k !== ""));
t("a task deleted just inside 30 days stays", has("tasks", "id", "kept-deleted") && !r2.deleted.includes("attachments/kept-deleted"));
t("a live task stays, with its files", has("tasks", "id", "alive") && !r2.deleted.includes("attachments/alive"));

t("a board archived just outside 30 days goes", !has("boards", "id", "old"));
t("with its tasks, stages, members and docs", !has("tasks", "id", "on-old") && !has("stages", "id", "s-old") && !has("board_members", "board_id", "old") && !has("board_docs", "id", "d-old"));
t("and their files: its tasks' and its docs'", ["attachments/on-old", "attachments/on-old-shot", "docs/old"].every((k) => r2.deleted.includes(k)));
t("a board archived just inside 30 days stays", has("boards", "id", "recent") && has("tasks", "id", "on-recent") && !r2.deleted.includes("docs/recent"));
t("a live board stays", has("boards", "id", "live"));

t("every file went while its row still pointed at it", r2.rowsStillThere());
t("the tick says what it purged", purged.tasks === 1 && purged.boards === 1 && purged.files === 5);
{
  const again = await purge(d1(db), bucket().files, NOW);
  t("a second tick finds nothing", again.tasks === 0 && again.boards === 0 && again.files === 0);
}

/* A backlog drains a batch at a time. */
{
  for (let i = 0; i < PURGE_TASKS + 5; i++) task(`old-${i}`, "live", outside);
  const first = await purge(d1(db), bucket().files, NOW);
  const second = await purge(d1(db), bucket().files, NOW);
  t("a tick stops at its batch, and the next takes the rest", first.tasks === PURGE_TASKS && second.tasks === 5);
}

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) {
    failed++;
    console.error(`FAIL ${name}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} purge checks passed`);
if (failed) process.exit(1);
