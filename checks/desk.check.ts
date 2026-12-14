/* ============================================================================
   Desk's agent (COPL-252): src/worker/repo/desk.ts, the Desk exception in
   src/domain/messages.ts, and the name kept for it.
   ----------------------------------------------------------------------------
   Run: npm run check. The message rule is a pure function. The agent is
   made and put on boards against the real migrations on an in-memory
   SQLite (checks/worker.ts), and its viewer is held to the board rules the
   routes use (requireBoard), so its narrow reach is the ordinary agent one.
   ========================================================================== */

import { d1, sqlite } from "./worker.ts";

const { mayMessage } = await import("../src/domain/messages.ts");
const { DESK_NAME, deskViewer, ensureDesk, findDesk, joinDeskBoards } = await import("../src/worker/repo/desk.ts");
const { requireBoard } = await import("../src/worker/access.ts");
const { Changes } = await import("../src/worker/live.ts");
const { parseName } = await import("../src/worker/routes/agents.ts");
const { findUserById } = await import("../src/worker/repo/users.ts");
type MessageParty = import("../src/domain/messages.ts").MessageParty;

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);
const throws = async (fn: () => unknown) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

/* --- who Desk may message --- */
const sam: MessageParty = { id: "sam", kind: "person", ownerId: null };
const desk: MessageParty = { id: "desk", kind: "agent", ownerId: "sam", workFrom: "owner", desk: true };
const dev: MessageParty = { id: "dev", kind: "agent", ownerId: "sam", workFrom: "owner" };
const adas: MessageParty = { id: "adas", kind: "agent", ownerId: "ada", workFrom: "members" };
const ok = (v: ReturnType<typeof mayMessage>, trusted: boolean) => v.ok && v.trusted === trusted;
const no = (v: ReturnType<typeof mayMessage>) => !v.ok;

t("Desk messages its owner's other agents, untrusted", ok(mayMessage(desk, dev), false));
t("those agents answer Desk, untrusted", ok(mayMessage(dev, desk, { reply: true }), false));
t("an agent doesn't start a conversation with Desk", no(mayMessage(dev, desk)));
t("Desk doesn't message someone else's agent, even an open one", no(mayMessage(desk, adas)) && no(mayMessage(desk, adas, { sharesBoard: true })));
t("someone else's agent doesn't answer into Desk", no(mayMessage(adas, desk, { reply: true })));
t("nobody messages Desk, its owner included: it is a chat", no(mayMessage(sam, desk)));
t("Desk still messages its owner, as any agent may", ok(mayMessage(desk, sam), true));
t("other agents still don't message each other", no(mayMessage(dev, { ...dev, id: "dev2" })));

/* --- the agent --- */
const db = sqlite();
db.exec(`
  INSERT INTO users (id, email, handle) VALUES ('sam', 'sam@x.test', 'sam'), ('ada', 'ada@x.test', 'ada');
  INSERT INTO boards (id, name, key, created_by) VALUES ('b1', 'Mine', 'MINE', 'sam'), ('b2', 'Ada''s', 'ADA', 'ada'),
    ('b3', 'Old', 'OLD', 'sam'), ('b4', 'Not mine', 'NOPE', 'ada');
  UPDATE boards SET archived_at = '2026-01-01' WHERE id = 'b3';
  INSERT INTO board_members (board_id, user_id, role) VALUES ('b1', 'sam', 'owner'), ('b2', 'ada', 'owner'), ('b2', 'sam', 'viewer'),
    ('b3', 'sam', 'owner'), ('b4', 'ada', 'owner');
`);
const real = d1(db);
const owner = (await findUserById(real, "sam"))!;

const made = await ensureDesk(real, owner);
t("Desk is the owner's agent, sam/desk", made.kind === "agent" && made.owner_id === "sam" && made.handle === `sam/${DESK_NAME}`);
const again = await ensureDesk(real, owner);
t("asking again finds the same Desk", again.id === made.id && (await findDesk(real, "sam"))?.id === made.id);
const row = db.prepare(`SELECT desk, work_from, paused_at FROM agents WHERE user_id = ?`).get(made.id) as { desk: number; work_from: string; paused_at: string | null };
t("it is marked as Desk, takes work from its owner only", row.desk === 1 && row.work_from === "owner" && row.paused_at === null);
t("it has no grants: no notes, no calendar", (db.prepare(`SELECT count(*) AS n FROM agent_grants WHERE agent_id = ?`).get(made.id) as { n: number }).n === 0);
t("it has no tokens", (db.prepare(`SELECT count(*) AS n FROM api_tokens WHERE user_id = ?`).get(made.id) as { n: number }).n === 0);
t("an agent has no Desk of its own", await throws(() => ensureDesk(real, made)));

const changes = new Changes();
const joined = await joinDeskBoards(real, made, changes);
t("it joins the owner's open boards, not archived ones or theirs alone", joined.sort().join(",") === "b1,b2");
const roles = db.prepare(`SELECT board_id, role FROM board_members WHERE user_id = ? ORDER BY board_id`).all(made.id) as { board_id: string; role: string }[];
t("as an editor on each", roles.every((r) => r.role === "editor") && roles.length === 2);
t("the boards' audiences hear of it", changes.events(null).has("ada") && changes.events(null).has("sam"));

const viewer = (await deskViewer(real, made))!;
t("its viewer is the agent with its owner, no token", viewer.user.id === made.id && viewer.agent?.owner.id === "sam" && !viewer.access);
t("on its owner's board it edits, never owns", (await requireBoard(real, viewer, "b1", "editor")).role === "editor" && (await throws(() => requireBoard(real, viewer, "b1", "owner"))));
t("where its owner is a viewer, so is it", (await requireBoard(real, viewer, "b2")).role === "viewer" && (await throws(() => requireBoard(real, viewer, "b2", "editor"))));
t("a board its owner isn't on is not there", await throws(() => requireBoard(real, viewer, "b4")));

db.exec(`DELETE FROM board_members WHERE board_id = 'b1' AND user_id = '${made.id}'`);
db.exec(`INSERT INTO boards (id, name, key, created_by) VALUES ('b5', 'New', 'NEW', 'sam'); INSERT INTO board_members (board_id, user_id, role) VALUES ('b5', 'sam', 'owner');`);
const later = await joinDeskBoards(real, made, new Changes());
t("later it joins boards the owner joined since", later.join(",") === "b5");
t("a board it was taken off stays without it", !(db.prepare(`SELECT 1 FROM board_members WHERE board_id = 'b1' AND user_id = ?`).get(made.id)));
t("nothing new, nothing joined", (await joinDeskBoards(real, made, new Changes())).length === 0);

db.exec(`UPDATE agents SET paused_at = '2026-12-14' WHERE user_id = '${made.id}'`);
t("a paused Desk has no viewer, so it can't act", (await deskViewer(real, made)) === null);
db.exec(`UPDATE agents SET paused_at = NULL WHERE user_id = '${made.id}'`);
/* As deleteAgent leaves it: disabled, renamed. */
db.exec(`UPDATE users SET disabled_at = '2026-12-14', handle = 'sam/desk (deleted 1a2b)' WHERE id = '${made.id}'`);
const fresh = await ensureDesk(real, owner);
t("a deleted Desk is made fresh on next use", fresh.id !== made.id && fresh.handle === "sam/desk");

db.exec(`INSERT INTO users (id, email, handle) VALUES ('zed', 'zed@x.test', 'zed');
  INSERT INTO users (id, email, handle, kind, owner_id) VALUES ('zd', 'zd@agent.invalid', 'zed/desk', 'agent', 'zed');
  INSERT INTO agents (user_id, name) VALUES ('zd', 'desk');`);
const zed = (await findUserById(real, "zed"))!;
t("an agent of theirs already called desk is not taken over", await throws(() => ensureDesk(real, zed)));

t("nobody names their own agent desk", await throws(() => parseName("desk")) && !(await throws(() => parseName("desker"))));

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
console.log(`\n${cases.length - failed}/${cases.length} desk checks passed`);
if (failed) process.exit(1);
