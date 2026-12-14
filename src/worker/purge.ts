/* ============================================================================
   The purge (COPL-113, part of COPL-111).
   ----------------------------------------------------------------------------
   Deleting a task sets tasks.deleted_at and deleting a board sets
   boards.archived_at; nothing reads either back (there is no trash and no
   undo), and the rows stay, with their files in R2. On the hourly
   housekeeping tick, what was deleted over PURGE_AFTER_MS ago goes for good:

     tasks    deleted over 30 days ago: their R2 files first (the task's
              attachments, its comments' images included), then the row.
     boards   archived over 30 days ago, which the UI calls deleting: the
              files of every task on them and of their docs, then the board.

   Everything else goes by the foreign keys' cascades: a task's comments,
   labels, assignees, dependencies, inbox items, claims, files, code links,
   attachments rows and its events, which is the point; a board's tasks,
   stages, labels, members, invites, docs, repos and change log. A purged
   task's children are already unparented (deleteTask), and runs keep a
   null task_id. The window leaves room for an undo later without changing
   any of this; until then it is simply how long a deletion waits.

   Files go before rows, so a failure in R2 leaves the rows to try again on
   the next tick rather than files nothing points at (COPL-114 reconciles
   those anyway). Each tick takes at most PURGE_TASKS tasks and
   PURGE_BOARDS boards, and R2 at most R2_BATCH keys a call, so one tick
   stays small and a backlog drains over the next ones. Finding what is due
   reads by index (tasks_deleted, migration 0042) and the boards table,
   which is small. Nothing purged is anyone's to see, so nobody is notified.

   No value imports, so checks/purge.check.ts runs it on node:sqlite.
   ========================================================================== */

/** How long a deleted task or archived board waits before it is purged. */
export const PURGE_AFTER_MS = 30 * 24 * 3600 * 1000;
/** Tasks purged per tick. */
export const PURGE_TASKS = 100;
/** Boards purged per tick. */
export const PURGE_BOARDS = 2;
/** Keys per R2 delete call: R2 takes at most 1000. */
export const R2_BATCH = 1000;

/** What the purge needs of the bucket. */
export type Files = Pick<R2Bucket, "delete">;

export interface Purged {
  tasks: number;
  boards: number;
  files: number;
}

async function deleteFiles(files: Files, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += R2_BATCH) await files.delete(keys.slice(i, i + R2_BATCH));
}

/** One tick's purge: deleted tasks, then archived boards, each due one with its files. */
export async function purge(db: D1Database, files: Files, now = new Date()): Promise<Purged> {
  const before = new Date(now.getTime() - PURGE_AFTER_MS).toISOString();
  const out: Purged = { tasks: 0, boards: 0, files: 0 };

  const { results: tasks } = await db
    .prepare(`SELECT id FROM tasks WHERE deleted_at < ?1 ORDER BY deleted_at LIMIT ?2`)
    .bind(before, PURGE_TASKS)
    .all<{ id: string }>();
  if (tasks.length) {
    const ids = JSON.stringify(tasks.map((t) => t.id));
    const { results: keys } = await db
      .prepare(`SELECT key FROM attachments WHERE task_id IN (SELECT value FROM json_each(?1)) AND key IS NOT NULL`)
      .bind(ids)
      .all<{ key: string }>();
    await deleteFiles(
      files,
      keys.map((k) => k.key),
    );
    const gone = await db
      .prepare(`DELETE FROM tasks WHERE id IN (SELECT value FROM json_each(?1)) AND deleted_at < ?2`)
      .bind(ids, before)
      .run();
    out.tasks = gone.meta.changes ?? 0;
    out.files += keys.length;
  }

  const { results: boards } = await db
    .prepare(`SELECT id FROM boards WHERE archived_at < ?1 ORDER BY archived_at LIMIT ?2`)
    .bind(before, PURGE_BOARDS)
    .all<{ id: string }>();
  for (const { id } of boards) {
    const { results: keys } = await db
      .prepare(
        `SELECT a.key FROM attachments a JOIN tasks t ON t.id = a.task_id WHERE t.board_id = ?1 AND a.key IS NOT NULL
         UNION ALL SELECT key FROM board_docs WHERE board_id = ?1 AND key IS NOT NULL`,
      )
      .bind(id)
      .all<{ key: string }>();
    await deleteFiles(
      files,
      keys.map((k) => k.key),
    );
    const gone = await db.prepare(`DELETE FROM boards WHERE id = ?1 AND archived_at < ?2`).bind(id, before).run();
    out.boards += gone.meta.changes ?? 0;
    out.files += keys.length;
  }
  return out;
}
