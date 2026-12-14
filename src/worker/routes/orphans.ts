/* ============================================================================
   R2 objects no row points at (COPL-114, part of COPL-111).
   ----------------------------------------------------------------------------
   A file in R2 belongs to a row: an attachment (a task's file, or a
   comment's image), a board doc, or someone's avatar, people and agents
   alike. A few paths leave one behind with nothing pointing at it: an
   upload never attached (the new-task form holds keys until the task
   exists, and may be closed first), an upload whose row failed to go in, a
   doc or avatar replaced while the delete of the old one failed. The purge
   (purge.ts) deletes the files of what it removes, so after it, an object
   no row names is garbage, not something soft-deleted.

     GET    /api/admin/files/orphans   lists them: nothing is deleted
     DELETE /api/admin/files/orphans   deletes the ones it finds right then

   Both are an admin's alone. Only the key spaces Copland writes are looked
   at (`attachments/`, which docs share, and `avatars/`), and an object
   younger than ORPHAN_AGE_MS is never an orphan: an upload that is still
   to be attached, or a write still in flight. The bucket is listed a page
   at a time and each page checked against the rows in one read, so the
   cost is the bucket's size, which is why this is a route someone runs now
   and then rather than a cron pass.
   ========================================================================== */

import { requireAdmin } from "../access";
import type { Env } from "../env";
import { json } from "../http";
import type { Viewer } from "@/domain/types";
import { PREFIX } from "./attachments";
import { AVATAR_PREFIX } from "../repo/users";

/** How old an object with no row must be to count as an orphan. */
export const ORPHAN_AGE_MS = 24 * 3600 * 1000;
/** Orphans named in a response; the counts are always whole. */
export const ORPHANS_SHOWN = 200;
const PAGE = 1000;

/** What finding them needs of the bucket. */
export type Bucket = Pick<R2Bucket, "list" | "delete">;

export interface Orphan {
  key: string;
  size: number;
  uploaded: string;
}

export interface Orphans {
  /** Objects looked at, in Copland's key spaces. */
  listed: number;
  /** Of those, how many no row names and are old enough to be orphans. */
  orphans: number;
  /** Their size in bytes. */
  bytes: number;
  /** Deleted by this call: 0 for a GET. */
  deleted: number;
  /** The first ORPHANS_SHOWN of them, oldest page first. */
  shown: Orphan[];
}

/** Walks Copland's key spaces and finds the orphans, deleting each page's when `remove` says so. */
export async function findOrphans(db: D1Database, bucket: Bucket, remove: boolean, now = new Date()): Promise<Orphans> {
  const before = now.getTime() - ORPHAN_AGE_MS;
  const out: Orphans = { listed: 0, orphans: 0, bytes: 0, deleted: 0, shown: [] };
  for (const prefix of [PREFIX, AVATAR_PREFIX]) {
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, cursor, limit: PAGE });
      out.listed += page.objects.length;
      const keys = JSON.stringify(page.objects.map((o) => o.key));
      const { results } = await db
        .prepare(
          `SELECT key FROM attachments WHERE key IN (SELECT value FROM json_each(?1))
           UNION SELECT key FROM board_docs WHERE key IN (SELECT value FROM json_each(?1))
           UNION SELECT avatar_key FROM users WHERE avatar_key IN (SELECT value FROM json_each(?1))`,
        )
        .bind(keys)
        .all<{ key: string }>();
      const named = new Set(results.map((r) => r.key));
      const orphans = page.objects.filter((o) => !named.has(o.key) && o.uploaded.getTime() < before);
      for (const o of orphans) {
        out.orphans++;
        out.bytes += o.size;
        if (out.shown.length < ORPHANS_SHOWN) out.shown.push({ key: o.key, size: o.size, uploaded: o.uploaded.toISOString() });
      }
      if (remove && orphans.length) {
        await bucket.delete(orphans.map((o) => o.key));
        out.deleted += orphans.length;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return out;
}

/** GET /api/admin/files/orphans: what DELETE would remove, removing nothing. */
export async function getOrphans(env: Env, viewer: Viewer): Promise<Response> {
  requireAdmin(viewer);
  return json(await findOrphans(env.DB, env.FILES, false));
}

/** DELETE /api/admin/files/orphans: removes the orphans found right then, by the same rules as GET. */
export async function deleteOrphans(env: Env, viewer: Viewer): Promise<Response> {
  requireAdmin(viewer);
  return json(await findOrphans(env.DB, env.FILES, true));
}
