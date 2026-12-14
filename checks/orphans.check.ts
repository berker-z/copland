/* ============================================================================
   R2 objects no row points at (src/worker/routes/orphans.ts, COPL-114).
   ----------------------------------------------------------------------------
   Run: npm run check. The real migrations on node:sqlite and a bucket that
   lists by prefix in pages. A file an attachment, a comment's image, a
   board doc or an avatar names is kept; one nothing names and over a day
   old is an orphan; a younger one never is (an upload still to be
   attached); a key outside Copland's key spaces is never looked at. GET
   lists and deletes nothing, DELETE deletes what GET listed, and both are
   an admin's alone.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";
import type { Viewer } from "../src/domain/types.ts";

const { findOrphans, getOrphans, deleteOrphans, ORPHAN_AGE_MS } = await import("../src/worker/routes/orphans.ts");

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const NOW = new Date("2026-12-14T12:00:00.000Z");
const old = new Date(NOW.getTime() - ORPHAN_AGE_MS - 60_000);
const young = new Date(NOW.getTime() - ORPHAN_AGE_MS + 60_000);

const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle, is_admin, avatar_key) VALUES ('sam', 'sam@x.test', 'sam', 1, 'avatars/sam'), ('kim', 'kim@x.test', 'kim', 0, NULL);
  INSERT INTO users (id, email, handle, kind, owner_id, avatar_key) VALUES ('dev', 'dev@agents.invalid', 'sam/dev', 'agent', 'sam', 'avatars/dev');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'B', 'BB', 'sam');
  INSERT INTO stages (id, board_id, name, position, category) VALUES ('todo', 'b1', 'todo', 0, 'todo');
  INSERT INTO tasks (id, board_id, number, title, stage_id, created_by) VALUES ('t1', 'b1', 1, 'one', 'todo', 'sam');
  INSERT INTO comments (id, task_id, author_id, text) VALUES ('c1', 't1', 'sam', 'look');
  INSERT INTO attachments (id, task_id, name, kind, key, added_by) VALUES ('a1', 't1', 'spec', 'file', 'attachments/file', 'sam');
  INSERT INTO attachments (id, task_id, comment_id, name, kind, key, added_by) VALUES ('a2', 't1', 'c1', 'shot.png', 'image', 'attachments/shot', 'sam');
  INSERT INTO board_docs (id, board_id, name, mime, size, key, added_by) VALUES ('d1', 'b1', 'spec.md', 'text/markdown', 1, 'attachments/doc', 'sam');
`);

/** A bucket listing in pages of `per`, as R2 does, that records what it deletes. */
function bucket(objects: Array<{ key: string; uploaded: Date; size?: number }>, per = 2) {
  const live = new Map(objects.map((o) => [o.key, { key: o.key, uploaded: o.uploaded, size: o.size ?? 10 }]));
  const deleted: string[] = [];
  return {
    deleted,
    has: (key: string) => live.has(key),
    bucket: {
      list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
        const all = [...live.values()].filter((o) => o.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
        const from = cursor ? Number(cursor) : 0;
        const page = all.slice(from, from + per);
        const truncated = from + per < all.length;
        return { objects: page, truncated, cursor: truncated ? String(from + per) : undefined, delimitedPrefixes: [] };
      },
      delete: async (keys: string | string[]) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          deleted.push(k);
          live.delete(k);
        }
      },
    } as unknown as R2Bucket,
  };
}

const objects = [
  { key: "attachments/file", uploaded: old },
  { key: "attachments/shot", uploaded: old },
  { key: "attachments/doc", uploaded: old },
  { key: "avatars/sam", uploaded: old },
  { key: "avatars/dev", uploaded: old },
  { key: "attachments/lost-upload", uploaded: old, size: 300 },
  { key: "avatars/replaced", uploaded: old, size: 40 },
  { key: "attachments/just-uploaded", uploaded: young },
  { key: "elsewhere/not-ours", uploaded: old },
];

{
  const b = bucket(objects);
  const found = await findOrphans(d1(db), b.bucket, false, NOW);
  t("every object in Copland's key spaces is looked at, across pages", found.listed === 8);
  t(
    "the orphans are the files nothing names and over a day old",
    found.orphans === 2 && found.shown.map((o) => o.key).sort().join() === "attachments/lost-upload,avatars/replaced",
  );
  t("with their size", found.bytes === 340);
  t("a listing deletes nothing", found.deleted === 0 && b.deleted.length === 0);
}

{
  const b = bucket(objects);
  const removed = await findOrphans(d1(db), b.bucket, true, NOW);
  t("removing deletes exactly the orphans", removed.deleted === 2 && b.deleted.sort().join() === "attachments/lost-upload,avatars/replaced");
  t("an attachment's, a comment image's and a doc's files stay", ["attachments/file", "attachments/shot", "attachments/doc"].every(b.has));
  t("a person's and an agent's avatars stay", b.has("avatars/sam") && b.has("avatars/dev"));
  t("an upload under a day old stays, however unattached", b.has("attachments/just-uploaded"));
  t("a key outside Copland's key spaces is never touched", b.has("elsewhere/not-ours"));
  const again = await findOrphans(d1(db), b.bucket, true, NOW);
  t("a second pass finds nothing", again.orphans === 0 && again.deleted === 0);
}

/* Only an admin. */
{
  const b = bucket(objects);
  const env = { DB: d1(db), FILES: b.bucket } as unknown as Parameters<typeof getOrphans>[0];
  const person = (id: string, isAdmin: boolean) => ({ id, kind: "person" as const, email: `${id}@x.test`, handle: id, avatar: null, isAdmin, ownerId: null });
  const kim: Viewer = { user: person("kim", false) };
  const dev: Viewer = {
    user: { id: "dev", kind: "agent", email: null, handle: "sam/dev", avatar: null, isAdmin: false, ownerId: "sam" },
    agent: { owner: person("sam", true), grants: [], workFrom: "owner", description: "" },
  };
  const status = async (call: () => Promise<Response>) => {
    try {
      return (await call()).status;
    } catch (error) {
      return (error as { status?: number }).status ?? 500;
    }
  };
  t("someone who isn't an admin is refused a listing", (await status(() => getOrphans(env, kim))) === 403);
  t("and a delete, which deletes nothing", (await status(() => deleteOrphans(env, kim))) === 403 && b.deleted.length === 0);
  t("an admin's agent is refused too: it is not an admin", (await status(() => deleteOrphans(env, dev))) === 403 && b.deleted.length === 0);
  const sam: Viewer = { user: person("sam", true) };
  t("an admin may list", (await status(() => getOrphans(env, sam))) === 200 && b.deleted.length === 0);
}

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) {
    failed++;
    console.error(`FAIL ${name}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} orphan file checks passed`);
if (failed) process.exit(1);
