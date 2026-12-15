/* ============================================================================
   A plan, published whole (COPL-303).
   ----------------------------------------------------------------------------
   POST /api/boards/:id/plans takes an epic (or an existing parent), its
   stories, and each story's tasks, every one with a temporary id so they can
   name each other in dependsOn before they have keys. It checks the whole
   plan first and refuses it, naming what is wrong, before anything is
   written: a task that is not under a story, a story without exactly one
   assignee, a dependency loop, a missing parent, assignee, label or
   dependency, a temporary id used twice.

   Then one D1 batch writes it, and D1 runs a batch as one transaction: every
   statement lands or none does, so a failure part-way (a constraint, a lost
   connection) leaves nothing of the plan behind, and the same plan can
   simply be sent again. Inside the batch the plan's tasks go in parked (the
   board's backlog stage, when it has one) and are moved to their ready stage
   by the batch's last task write, after everything else of the plan, so even
   inside the transaction nothing is ready before the whole plan exists. The
   parents above an existing parent follow in the same batch, as for any
   create (routes/tasks.ts followStatements).

   Sending the same plan twice (a retry after a timeout) doesn't make it
   twice: the plan's key (the caller's idempotencyKey, or else a hash of the
   plan) is written in the same batch (plans, migration 0052), and a plan
   whose key the same principal used on the board in the last day is
   answered with what that one made. Two copies at once: the second batch
   fails on the key and is answered the same way.

   Body:
     { idempotencyKey?, parentId? | epic?: Item,
       stories?: [Item & { assigneeIds: [one], tasks?: Item[] }],
       tasks?: Item[] }          (only when parentId is a story)
     Item = { id, title, brief?, priority?, labelIds?, dependsOn? }
   An epic may also take assigneeIds. A story's tasks go to the story's
   assignee. dependsOn names temporary ids of the plan or ids of tasks
   already on the board.

   Returns { keys: { [temporary id]: "CPL-12" }, alsoMoved?, replayed? }.
   ========================================================================== */

import { defaultStage } from "@/domain/tasks";
import type { AlsoMoved, Level, Priority, Viewer } from "@/domain/types";
import { requireBoard } from "../access";
import type { Env } from "../env";
import { badRequest, json, nowIso, readJson, sha256Hex } from "../http";
import type { Changes } from "../live";
import { boardAudience, bumpStatement, taskChange, versionOf } from "../repo/boards";
import { inboxAudience, inboxStatements, type NewInboxItem } from "../repo/inbox";
import { bottomRank, eventStatement, listStages } from "../repo/tasks";
import {
  followStatements,
  parseBrief,
  parsePriority,
  parseTitle,
  requireAssignable,
  requireLabels,
  type FollowRow,
} from "./tasks";

/** At most this many tasks in one plan, epic and stories included. */
export const PLAN_MAX = 100;
/** How long a plan's key answers a retry. */
const REPLAY_MS = 24 * 60 * 60 * 1000;
const TEMP_ID = /^[A-Za-z0-9_.:-]{1,40}$/;

interface PlanItem {
  temp: string;
  id: string;
  level: Level;
  /** Temporary id of its parent in the plan, or null: under the plan's existing parent (or none, for the epic). */
  parentTemp: string | null;
  title: string;
  brief: string;
  priority: Priority;
  labelIds: string[];
  assigneeIds: string[];
  dependsOn: string[];
  /** Where it is said, for refusals: `stories[1].tasks[0] ("title")`. */
  where: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function idList(raw: unknown, what: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string") || raw.length > 50) {
    throw badRequest(`${what} must be an array of at most 50 ids`);
  }
  return [...new Set(raw as string[])];
}

function parseItem(raw: unknown, where: string, level: Level, parentTemp: string | null, allowed: string[]): PlanItem {
  if (!isObject(raw)) throw badRequest(`${where} must be an object`);
  const extra = Object.keys(raw).filter((k) => !allowed.includes(k));
  if (extra.length) {
    const hint = extra.includes("assigneeIds") && level === "task" ? ": a story's tasks go to the story's one assignee" : "";
    throw badRequest(`${where} has ${extra.map((k) => `\`${k}\``).join(", ")}, which a ${level} in a plan doesn't take${hint}`);
  }
  if (typeof raw.id !== "string" || !TEMP_ID.test(raw.id)) {
    throw badRequest(`${where} needs an \`id\`: a temporary id of up to 40 letters, digits, - _ . or :`);
  }
  const named = `${where} ("${typeof raw.title === "string" ? raw.title.trim().slice(0, 60) : raw.id}")`;
  const field = <T>(parse: () => T): T => {
    try {
      return parse();
    } catch (error) {
      throw badRequest(`${named}: ${(error as Error).message}`);
    }
  };
  return {
    temp: raw.id,
    id: crypto.randomUUID(),
    level,
    parentTemp,
    title: field(() => parseTitle(raw.title)),
    brief: raw.brief === undefined ? "" : field(() => parseBrief(raw.brief)),
    priority: raw.priority === undefined ? "normal" : field(() => parsePriority(raw.priority)),
    labelIds: field(() => idList(raw.labelIds, "`labelIds`")),
    assigneeIds: field(() => idList(raw.assigneeIds, "`assigneeIds`")),
    dependsOn: field(() => idList(raw.dependsOn, "`dependsOn`")),
    where: named,
  };
}

const ITEM = ["id", "title", "brief", "priority", "labelIds", "dependsOn"];

/** The plan's items in the order they go on the board: the epic, then each story followed by its tasks. */
function parsePlan(body: Record<string, unknown>, parent: { level: Level } | null): PlanItem[] {
  const items: PlanItem[] = [];
  let storyParent: string | null = null;
  if (body.epic !== undefined) {
    const epic = parseItem(body.epic, "epic", "epic", null, [...ITEM, "assigneeIds"]);
    items.push(epic);
    storyParent = epic.temp;
  }
  const stories = body.stories === undefined ? [] : body.stories;
  const tasks = body.tasks === undefined ? [] : body.tasks;
  if (!Array.isArray(stories)) throw badRequest("`stories` must be an array");
  if (!Array.isArray(tasks)) throw badRequest("`tasks` must be an array");
  if (parent?.level === "story") {
    if (stories.length) throw badRequest("The parent is a story: a plan under it has `tasks`, not `stories`");
  } else if (tasks.length) {
    throw badRequest("Every task in a plan is under a story: put `tasks` inside a story of `stories`, or give a story as the parent");
  }
  if (parent && parent.level === "milestone") throw badRequest("A milestone is a checkpoint: a plan can't go under it");
  if (!stories.length && !tasks.length) throw badRequest("The plan is empty: give `stories` (or `tasks` under a story parent)");
  stories.forEach((raw, i) => {
    const story = parseItem(raw, `stories[${i}]`, "story", storyParent, [...ITEM, "assigneeIds", "tasks"]);
    if (story.assigneeIds.length !== 1) {
      throw badRequest(`${story.where} has ${story.assigneeIds.length} assignees: a story has exactly one, who does its tasks`);
    }
    items.push(story);
    const under = (raw as Record<string, unknown>).tasks ?? [];
    if (!Array.isArray(under)) throw badRequest(`${story.where}: \`tasks\` must be an array`);
    under.forEach((t, j) => {
      const task = parseItem(t, `stories[${i}].tasks[${j}]`, "task", story.temp, ITEM);
      task.assigneeIds = story.assigneeIds;
      items.push(task);
    });
  });
  tasks.forEach((t, j) => items.push(parseItem(t, `tasks[${j}]`, "task", null, ITEM)));
  if (items.length > PLAN_MAX) throw badRequest(`A plan has at most ${PLAN_MAX} tasks, epic and stories included; this one has ${items.length}`);
  return items;
}

/**
 * Every dependency names something, nothing depends on what holds it (a
 * story can't wait on its own epic, a task on its own story: neither closes
 * before it does), and the new edges make no loop. Existing tasks can't
 * depend on the plan's, so a loop can only run through the plan's own.
 */
function checkPlanDependencies(items: PlanItem[], existing: Set<string>) {
  const byTemp = new Map(items.map((i) => [i.temp, i]));
  for (const item of items) {
    for (const ref of item.dependsOn) {
      if (ref === item.temp) throw badRequest(`${item.where} depends on itself`);
      if (!byTemp.has(ref) && !existing.has(ref)) {
        throw badRequest(`${item.where} depends on "${ref}", which is neither a temporary id in this plan nor a task on this board`);
      }
      for (let up = item.parentTemp; up; up = byTemp.get(up)?.parentTemp ?? null) {
        if (up === ref) throw badRequest(`${item.where} depends on ${byTemp.get(up)!.where}, which holds it: it would wait forever`);
      }
    }
  }
  /* Depth-first over the plan's own edges; meeting a task still on the path is a loop. */
  const state = new Map<string, "on" | "done">();
  const path: PlanItem[] = [];
  const visit = (item: PlanItem) => {
    if (state.get(item.temp) === "done") return;
    if (state.get(item.temp) === "on") {
      const loop = path.slice(path.indexOf(item)).map((i) => `"${i.temp}"`);
      throw badRequest(`The plan's dependencies make a loop: ${[...loop, `"${item.temp}"`].join(" → ")}`);
    }
    state.set(item.temp, "on");
    path.push(item);
    for (const ref of item.dependsOn) {
      const next = byTemp.get(ref);
      if (next) visit(next);
    }
    path.pop();
    state.set(item.temp, "done");
  };
  items.forEach(visit);
}

async function replay(db: D1Database, boardId: string, actorId: string, planKey: string, since: string) {
  const row = await db
    .prepare(`SELECT task_ids FROM plans WHERE board_id = ?1 AND actor_id = ?2 AND plan_key = ?3 AND created_at >= ?4`)
    .bind(boardId, actorId, planKey, since)
    .first<{ task_ids: string }>();
  if (!row) return null;
  const ids = JSON.parse(row.task_ids) as Record<string, string>;
  const { results } = await db
    .prepare(
      `SELECT t.id, b.key || '-' || t.number AS key FROM tasks t JOIN boards b ON b.id = t.board_id
        WHERE t.id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(Object.values(ids)))
    .all<{ id: string; key: string }>();
  const keyOf = new Map(results.map((r) => [r.id, r.key]));
  return json({ keys: Object.fromEntries(Object.entries(ids).map(([temp, id]) => [temp, keyOf.get(id) ?? null])), replayed: true });
}

/** POST /api/boards/:id/plans: see the top of this file. */
export async function postPlan(
  request: Request,
  env: Env,
  viewer: Viewer,
  boardId: string,
  changes: Changes,
): Promise<Response> {
  const db = env.DB;
  const board = await requireBoard(db, viewer, boardId, "editor");
  const body = await readJson(request);
  const unknown = Object.keys(body).filter((k) => !["idempotencyKey", "parentId", "epic", "stories", "tasks"].includes(k));
  if (unknown.length) throw badRequest(`A plan doesn't take ${unknown.map((k) => `\`${k}\``).join(", ")}`);

  /* The plan's key, and an answer straight away when it has been published already. */
  if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !/^.{1,200}$/.test(body.idempotencyKey))) {
    throw badRequest("`idempotencyKey` must be a string of 1 to 200 characters");
  }
  const { idempotencyKey, ...plan } = body;
  const planKey = (idempotencyKey as string | undefined) ?? `hash:${await sha256Hex(JSON.stringify(plan))}`;
  const since = new Date(Date.now() - REPLAY_MS).toISOString();
  const earlier = await replay(db, board.id, viewer.user.id, planKey, since);
  if (earlier) return earlier;

  /* The parent: a new epic, or a task already on the board. */
  if ((body.epic === undefined) === (body.parentId === undefined)) {
    throw badRequest("A plan has either an `epic` to create or a `parentId` to go under, one of the two");
  }
  let parent: { id: string; level: Level; parentId: string | null; number: number } | null = null;
  if (body.parentId !== undefined) {
    if (typeof body.parentId !== "string") throw badRequest("`parentId` must be a task id");
    const row = await db
      .prepare(`SELECT id, level, parent_id, number FROM tasks WHERE id = ?1 AND board_id = ?2 AND deleted_at IS NULL`)
      .bind(body.parentId, board.id)
      .first<{ id: string; level: Level; parent_id: string | null; number: number }>();
    if (!row) throw badRequest("`parentId` is not a task on this board");
    parent = { id: row.id, level: row.level, parentId: row.parent_id, number: row.number };
  }
  const items = parsePlan(body, parent);

  /* A plan under an existing story: its tasks go to the story's one assignee. */
  if (parent?.level === "story") {
    const { results } = await db.prepare(`SELECT user_id FROM task_assignees WHERE task_id = ?1`).bind(parent.id).all<{ user_id: string }>();
    if (results.length !== 1) {
      throw badRequest(`The parent story has ${results.length} assignees: a story has exactly one, who does its tasks. Assign it first`);
    }
    for (const item of items) item.assigneeIds = [results[0].user_id];
  }

  /* Temporary ids: each defined once. */
  const seen = new Map<string, PlanItem>();
  for (const item of items) {
    const before = seen.get(item.temp);
    if (before) throw badRequest(`The temporary id "${item.temp}" is used twice: ${before.where} and ${item.where}`);
    seen.set(item.temp, item);
  }

  /* People, labels and dependencies, named. */
  const members = new Set(await boardAudience(db, board.id));
  const { results: labelRows } = await db.prepare(`SELECT id FROM labels WHERE board_id = ?1`).bind(board.id).all<{ id: string }>();
  const labels = new Set(labelRows.map((l) => l.id));
  for (const item of items) {
    const stranger = item.assigneeIds.find((id) => !members.has(id));
    if (stranger) throw badRequest(`${item.where} is assigned to "${stranger}", who is not a member of this board`);
    const unknown = item.labelIds.find((id) => !labels.has(id));
    if (unknown) throw badRequest(`${item.where} has the label "${unknown}", which is not a label of this board`);
  }
  /* An agent takes work only from whoever its owner lets give it some. */
  await requireAssignable(db, viewer, board.id, [...new Set(items.flatMap((i) => i.assigneeIds))]);
  await requireLabels(db, board.id, [...new Set(items.flatMap((i) => i.labelIds))]);
  const outside = [...new Set(items.flatMap((i) => i.dependsOn).filter((ref) => !seen.has(ref)))];
  const existing = new Set<string>();
  if (outside.length) {
    const { results } = await db
      .prepare(`SELECT id FROM tasks WHERE board_id = ?1 AND deleted_at IS NULL AND id IN (SELECT value FROM json_each(?2))`)
      .bind(board.id, JSON.stringify(outside))
      .all<{ id: string }>();
    for (const r of results) existing.add(r.id);
  }
  checkPlanDependencies(items, existing);

  /* Where it goes: ready is where a new task lands (the first todo stage); parked first when the board has a backlog. */
  const stages = await listStages(db, board.id);
  if (stages.length === 0) throw badRequest("This board has no stages");
  const ready = defaultStage(stages)!;
  const parked = stages.find((s) => s.category === "backlog") ?? ready;
  const firstRank = await bottomRank(db, ready.id);
  const next = (await db.prepare(`SELECT next_number FROM boards WHERE id = ?1`).bind(board.id).first<{ next_number: number }>())?.next_number ?? 0;

  const idOf = (ref: string) => seen.get(ref)?.id ?? ref;
  const parentIdOf = (item: PlanItem) => (item.parentTemp ? seen.get(item.parentTemp)!.id : (parent?.id ?? null));
  const now = nowIso();
  const rows: FollowRow[] = items.map((item, i) => ({
    id: item.id,
    parent_id: parentIdOf(item),
    stage_id: ready.id,
    rank: firstRank + i,
    number: next + i,
    completed_at: null,
  }));
  /* The existing parent, and those above it, follow the plan once it is ready. */
  const firstChild = items.find((i) => i.parentTemp === null)!;
  const follow = parent
    ? await followStatements(db, viewer, board, stages, { id: firstChild.id, number: next + items.indexOf(firstChild) }, { added: rows }, [parent.id])
    : { statements: [], moved: [] as AlsoMoved[], closed: [] };
  const assigned: NewInboxItem[] = items.flatMap((item) =>
    item.assigneeIds.map((userId) => ({ userId, kind: "assigned" as const, boardId: board.id, taskId: item.id, actorId: viewer.user.id })),
  );
  const ids = Object.fromEntries(items.map((i) => [i.temp, i.id]));

  let done: D1Result[];
  try {
    done = await db.batch([
      bumpStatement(db, board.id),
      /* First, so a second copy sent at once fails here and writes nothing. */
      db
        .prepare(`INSERT INTO plans (board_id, actor_id, plan_key, task_ids, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
        .bind(board.id, viewer.user.id, planKey, JSON.stringify(ids), now),
      /* Numbers from the board's counter, moved once for the whole plan in the same transaction. */
      ...items.map((item, i) =>
        db
          .prepare(
            `INSERT INTO tasks (id, board_id, number, title, brief, stage_id, rank, priority, start_date, due_date,
                                completed_at, parent_id, level, review_first, created_by, created_at, updated_at)
             SELECT ?1, ?2, next_number + ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, ?10, ?11, 0, ?12, ?13, ?13
               FROM boards WHERE id = ?2`,
          )
          .bind(item.id, board.id, i, item.title, item.brief, parked.id, firstRank + i, item.priority, now.slice(0, 10), parentIdOf(item), item.level, viewer.user.id, now),
      ),
      db.prepare(`UPDATE boards SET next_number = next_number + ?2 WHERE id = ?1`).bind(board.id, items.length),
      db
        .prepare(`INSERT INTO task_assignees (task_id, user_id) SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1)`)
        .bind(JSON.stringify(items.flatMap((i) => i.assigneeIds.map((u) => [i.id, u])))),
      db
        .prepare(`INSERT INTO task_labels (task_id, label_id) SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1)`)
        .bind(JSON.stringify(items.flatMap((i) => i.labelIds.map((l) => [i.id, l])))),
      db
        .prepare(`INSERT INTO task_dependencies (task_id, depends_on_id) SELECT value ->> '$[0]', value ->> '$[1]' FROM json_each(?1)`)
        .bind(JSON.stringify(items.flatMap((i) => i.dependsOn.map((d) => [i.id, idOf(d)])))),
      ...items.map((item) =>
        eventStatement(db, {
          boardId: board.id,
          taskId: item.id,
          actorId: viewer.user.id,
          kind: "task.created",
          after: { title: item.title, ...(item.dependsOn.length ? { dependsOn: item.dependsOn.map(idOf) } : {}) },
        }),
      ),
      ...inboxStatements(db, assigned),
      /* Last of the plan's own writes: the whole plan exists, now it is ready. */
      db
        .prepare(`UPDATE tasks SET stage_id = ?2 WHERE id IN (SELECT value FROM json_each(?1))`)
        .bind(JSON.stringify(items.map((i) => i.id)), ready.id),
      ...follow.statements,
    ]);
  } catch (error) {
    /* The same plan, sent at once: the other copy made it. */
    if (/plans/.test(String((error as Error)?.message))) {
      const other = await replay(db, board.id, viewer.user.id, planKey, since);
      if (other) return other;
    }
    throw error;
  }

  const { results } = await db
    .prepare(`SELECT id, number FROM tasks WHERE id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(items.map((i) => i.id)))
    .all<{ id: string; number: number }>();
  const numberOf = new Map(results.map((r) => [r.id, r.number]));
  const keys = Object.fromEntries(items.map((i) => [i.temp, `${board.key}-${numberOf.get(i.id)}`]));

  const news = await taskChange(db, board.id, versionOf(done[0]), [...items.map((i) => i.id), ...follow.moved.map((m) => m.id)], [], [parent?.id]);
  changes.board(await boardAudience(db, board.id), news, "boards");
  changes.notify(inboxAudience(assigned), "inbox");
  return json({ keys, ...(follow.moved.length ? { alsoMoved: follow.moved } : {}) }, { status: 201 });
}
