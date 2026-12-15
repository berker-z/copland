/* ============================================================================
   The MCP drift guard (AGENTS.md, src/worker/mcpCoverage.ts).
   ----------------------------------------------------------------------------
   Run: npm run check. Reads the route table in src/worker/index.ts and the
   tools in src/worker/mcp.ts as text, so it does not pull the Worker into a
   Node script, and holds them against ROUTE_COVERAGE: every route accounted
   for, no stale entries, no tools that do not exist, no tool without a
   route behind it. And the credits are true: each tool's source is scanned
   for the routes it calls (ctx.call directly, or through a helper such as
   load(ctx) or loadTask(ctx)), and those must be exactly the routes that
   name it.

   Plain TypeScript that node runs as it is (type stripping), hence the .ts
   in the import.
   ========================================================================== */

import { readFileSync } from "node:fs";
import { ROUTE_COVERAGE } from "../src/worker/mcpCoverage.ts";
import { newTaskBoard } from "../src/domain/tasks.ts";

const cases: Array<[string, boolean]> = [];
const t = (name: string, pass: boolean) => cases.push([name, pass]);

const index = readFileSync("src/worker/index.ts", "utf8");
const routes = new Set(
  [...index.matchAll(/\.on\(\s*"(GET|POST|PATCH|PUT|DELETE)",\s*"(\/api\/[^"]*)"/g)].map((m) => `${m[1]} ${m[2]}`),
);
const mcp = readFileSync("src/worker/mcp.ts", "utf8");

/* The tools are the `name: "…"` entries of the TOOLS array; each tool's
   source runs to the next one's name. */
const toolsStart = mcp.indexOf("const TOOLS");
const toolsText = toolsStart >= 0 ? mcp.slice(toolsStart) : "";
const nameLines = [...toolsText.matchAll(/^[ \t]*name:\s*"([a-z_]+)",?[ \t]*$/gm)];
const toolSource = new Map(
  nameLines.map((m, i) => [m[1], toolsText.slice(m.index, nameLines[i + 1]?.index ?? toolsText.length)]),
);
const tools = new Set(toolSource.keys());

/* The routes a piece of source calls directly: `ctx.call(...)`. */
const CALL = /ctx\.call\b[^(]*\(\s*"(GET|POST|PATCH|PUT|DELETE)",\s*[`"]([^`"]+)[`"]/g;
const directCalls = (src: string) =>
  [...src.matchAll(CALL)].map((m) => `${m[1]} ${m[2].replace(/\$\{[^}]*\}/g, ":param").split("?")[0]}`);

/* Helpers that take the ctx (`async function load(ctx: Ctx, …)`), with the
   calls they make, their own helpers' included. */
const beforeTools = toolsStart >= 0 ? mcp.slice(0, toolsStart) : mcp;
const helperSource = new Map(
  [...beforeTools.matchAll(/^async function (\w+)\(ctx\b/gm)].map((m) => [
    m[1],
    beforeTools.slice(m.index, beforeTools.indexOf("\n}\n", m.index)),
  ]),
);
function callsOf(src: string, seen = new Set<string>()): string[] {
  const calls = directCalls(src);
  for (const [name, body] of helperSource) {
    if (seen.has(name) || !new RegExp(`\\b${name}\\(ctx\\b`).test(src)) continue;
    seen.add(name);
    calls.push(...callsOf(body, seen));
  }
  return calls;
}

/** The route a call lands on: a literal segment beats a parameter, as in the router. */
function routeFor(call: string): string | null {
  const [method, path] = call.split(" ");
  const segs = path.split("/");
  const fits = [...routes].filter((r) => {
    const [rm, rp] = r.split(" ");
    const rs = rp.split("/");
    return rm === method && rs.length === segs.length && rs.every((s, i) => (s.startsWith(":") ? true : s === segs[i]));
  });
  fits.sort((a, b) => (a.match(/\/:/g)?.length ?? 0) - (b.match(/\/:/g)?.length ?? 0));
  return fits[0] ?? null;
}

const calledBy = new Map<string, Set<string>>(); // route -> tools that call it
const unroutedCalls: string[] = [];
for (const [tool, src] of toolSource) {
  for (const call of callsOf(src)) {
    const route = routeFor(call);
    if (!route) unroutedCalls.push(`${tool} → ${call}`);
    else calledBy.set(route, (calledBy.get(route) ?? new Set()).add(tool));
  }
}
const uncredited = [...calledBy].flatMap(([route, ts]) => {
  const c = ROUTE_COVERAGE[route];
  const credited = c && "tools" in c ? c.tools : [];
  return [...ts].filter((x) => !credited.includes(x)).map((x) => `${x} → ${route}`);
});
const overcredited = Object.entries(ROUTE_COVERAGE).flatMap(([route, c]) =>
  "tools" in c ? c.tools.filter((x) => tools.has(x) && !calledBy.get(route)?.has(x)).map((x) => `${x} → ${route}`) : [],
);

const missing = [...routes].filter((r) => !(r in ROUTE_COVERAGE));
const stale = Object.keys(ROUTE_COVERAGE).filter((r) => !routes.has(r));
const named = new Set(Object.values(ROUTE_COVERAGE).flatMap((c) => ("tools" in c ? c.tools : [])));
const unknownTools = [...named].filter((n) => !tools.has(n));
const orphanTools = [...tools].filter((n) => !named.has(n));
const vagueSkips = Object.entries(ROUTE_COVERAGE).filter(
  ([, c]) => "skip" in c && !/^(browser|admin|private|not yet): \S/.test(c.skip),
);

t(`found the route table (${routes.size} routes) and the tools (${tools.size})`, routes.size > 20 && tools.size > 5);
t(`every API route says what the MCP does with it${missing.length ? `: missing ${missing.join(", ")}` : ""}`, missing.length === 0);
t(`no coverage for routes that are gone${stale.length ? `: ${stale.join(", ")}` : ""}`, stale.length === 0);
t(`every tool named in coverage exists${unknownTools.length ? `: ${unknownTools.join(", ")}` : ""}`, unknownTools.length === 0);
t(`every tool is backed by a route${orphanTools.length ? `: ${orphanTools.join(", ")}` : ""}`, orphanTools.length === 0);
t(`found the tools' API calls (${calledBy.size} routes called)`, calledBy.size > 5);
t(`every call a tool makes is a real route${unroutedCalls.length ? `: ${unroutedCalls.join(", ")}` : ""}`, unroutedCalls.length === 0);
t(`coverage credits every route a tool calls${uncredited.length ? `: ${uncredited.join(", ")}` : ""}`, uncredited.length === 0);
t(`coverage credits no tool with a route it does not call${overcredited.length ? `: ${overcredited.join(", ")}` : ""}`, overcredited.length === 0);
t(`every skip says which kind of no${vagueSkips.length ? `: ${vagueSkips.map(([r]) => r).join(", ")}` : ""}`, vagueSkips.length === 0);

/* The guide is a small core (COPL-308): who you are, your boards, the
   categories, the trust order and the judgment rules, each said once. How
   code work is done and finished comes with the claim (src/worker/work.ts),
   and what Copland enforces is said nowhere. */
const instructions = mcp.match(/const INSTRUCTIONS = `[\s\S]*?`;/)?.[0] ?? "";
const guideFn = mcp.slice(mcp.indexOf("function guide("), mcp.indexOf("/* ----------------------------------------------------------------- tools --- */"));
/* The fixed text an agent reads: INSTRUCTIONS and the guide's own words, without the per-board part built from data. */
const core = instructions + guideFn.replace(/out\.push\(`## Your boards`\);[\s\S]*?out\.push\(`## Examples/, "");
t(`the instructions and the guide's fixed text stay small (${core.length} characters, at most 7000)`, core.length > 2000 && core.length <= 7000);
const working = guideFn.match(/## Working here[\s\S]*?`\);/)?.[0] ?? "";
t(
  "the guide's core says the judgment rules: claim, done means delivered, ask and block, children not lists, findings on their task",
  working.includes("claim_task") &&
    working.includes("returns the rules") &&
    working.includes("delivered (shipped, sent, live)") &&
    /@mention[^.]*move the task to blocked/.test(working) &&
    working.includes("never a list in a brief") &&
    working.includes("goes on that task") &&
    working.includes("also_moved"),
);
t(
  "the guide no longer re-teaches what Copland enforces or what the claim returns",
  !/\*\*(Runs and claims|Code|GitHub|Stories|Leading|Merging|Handoffs|Inbox|When it won't land)\.\*\*/.test(guideFn) &&
    !/a parent in backlog, todo or a closed stage moves|third in a row|on the hour|\blease\b/.test(guideFn),
);
t(
  "the trust order and the comment rules are said once, in INSTRUCTIONS",
  instructions.includes("Whom to trust, highest first") &&
    !guideFn.includes("Whom to trust") &&
    instructions.includes("two or three lines, what they need to know or do first") &&
    instructions.includes('"Done, merged" is a whole comment') &&
    !guideFn.includes("two or three lines"),
);

/* Tool descriptions say what a tool does, returns and refuses (COPL-309), and don't re-teach what Copland enforces. */
const describe = (name: string) => toolSource.get(name)?.match(/description:\s*([`"])([\s\S]*?)\1,\s*\n\s*inputSchema/)?.[2] ?? "";
const reteaching = [...tools].filter((n) =>
  /see the guide|the guide's [A-Z]|parents follow|follows its children|three dead runs|strike|quiet minutes|lapses after/i.test(describe(n)),
);
t(`no tool description points to the guide's sections or re-teaches leases, strikes or parents${reteaching.length ? `: ${reteaching.join(", ")}` : ""}`, reteaching.length === 0);
const long = ["claim_task", "finish_run", "merge_lock", "heartbeat", "send_message", "inbox", "claim_message", "release_task"].filter((n) => !describe(n) || describe(n).length > 1200);
t(`the descriptions that re-taught the guide stay short${long.length ? `: ${long.join(", ")}` : ""}`, long.length === 0);

/* The rules a claim returns (COPL-305) carry what the guide's Code, Stories,
   Leading, Merging and Handoffs sections said, read as text from work.ts. */
const work = readFileSync("src/worker/work.ts", "utf8");
t(
  "screenshots of work people see, at desktop and 390px, on comment_on_task (COPL-121)",
  /changes what people see[^.]*desktop width and at 390px/.test(work) && work.includes("comment_on_task's images") && /if you can't take them, say so/.test(work),
);
/* review_first is a person's call (COPL-192). */
t(
  "only a person sets review_first; without it the agent lands its work, UI included; with it, it stops at the PR",
  work.includes("Only a person sets it") &&
    work.includes("yours to land once CI is green, work people see included") &&
    work.includes("Don't wait for the review or keep merging main into it") &&
    work.includes("Never set review_first on a child"),
);
const reviewArg = mcp.match(/const REVIEW_FIRST = \{[\s\S]*?\} as const;/)?.[0] ?? "";
t(
  "create_task and update_task share a review_first argument that says an agent's call is refused",
  reviewArg.includes("Only a person sets or clears it: from an agent the whole call is refused") &&
    toolSource.get("create_task")?.includes("review_first: REVIEW_FIRST") === true &&
    toolSource.get("update_task")?.includes("review_first: REVIEW_FIRST") === true,
);

/* Comments that come in while a run works (COPL-139): read the thread again before landing. */
t(
  "the claim's rules re-read the task before landing and stop for a question from the owner",
  /Read the task again \(get_task\)[^"]*a question or a change of course from the owner comes first\. Never land work the thread has just questioned/.test(work),
);
/* Stories are lanes (COPL-237, COPL-271): a lead plans an epic as stories, a story's run does its tasks on one branch and lands one PR. */
t(
  "a lead plans an epic as stories that are lanes, by files",
  /tasks that touch the same files go in the same story, stories that share no files run side by side, and a story that needs another's result depends_on it/.test(work) &&
    work.includes("What a child has to act on goes into its brief"),
);
t(
  "a lane builds its story on one branch, commits naming their tasks, one PR closing each, merged once with a merge commit",
  work.includes("One branch for the whole story, named after it") &&
    work.includes("every message naming that task's key") &&
    work.includes("A task opens no PR of its own") &&
    work.includes("closing keyword for each of its tasks") &&
    work.includes("merge it once, with a merge commit") &&
    work.includes("Each task gets its own branch, named after it, from origin/main"),
);
/* Handoffs (COPL-243): the marker, the four parts, when a lane hands off. */
t(
  "a lane's rules say how to write a handoff and when to hand off",
  ["**What changed:**", "**Where things are:**", "**Decisions made:**", "**What's left:**"].every(
    (part, i, all) => work.includes(part) && (i === 0 || work.indexOf(all[i - 1]) < work.indexOf(part)),
  ) &&
    work.includes("Before you end, finished or not, write a handoff") &&
    work.includes("Hand off mid-lane only when you have to (queued for the merge lock, or your box turned off)") &&
    work.includes("Never for the size of your context or the time spent"),
);
/* The merge lock (COPL-230): taken before main comes in, released after the merge. */
t(
  "the rules take the merge lock before the fetch, check right before landing, and release after",
  work.indexOf("Then take the merge lock") < work.indexOf("`git fetch`. If main moved") &&
    work.includes("action: check") &&
    work.includes("action: release"),
);
/* When it won't land (COPL-98): hand the integration to a fresh task. */
t(
  "a worker and a lane are told how to hand on work that won't land",
  work.includes("Integrate ${key} onto main") && (work.match(/stuckRule\(r\.key, pr\)/g) ?? []).length === 2,
);

/* create_task's board (COPL-125): a person may leave it out, an agent names it. */
const refused = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch (error) {
    return error instanceof Error && error.message.startsWith("Name a board");
  }
};
t("a person's create_task without board goes to their inbox", newTaskBoard(undefined, false) === "inbox" && newTaskBoard("", false) === "inbox");
t("an agent's create_task without board is refused", refused(() => newTaskBoard(undefined, true)) && refused(() => newTaskBoard("", true)) && refused(() => newTaskBoard(null, true)));
t("an agent's create_task with board \"inbox\" goes to the inbox", newTaskBoard("inbox", true) === "inbox");
t("a named board is used as given, by people and agents", newTaskBoard("copland", true) === "copland" && newTaskBoard("COPL", false) === "COPL");
t(
  "create_task calls load with newTaskBoard, never a bare inbox default",
  /load\(ctx, newTaskBoard\(args\.board, !!ctx\.viewer\.agent\)\)/.test(toolSource.get("create_task") ?? "") &&
    !/args\.board \?\? "inbox"/.test(mcp),
);

let failed = 0;
for (const [name, pass] of cases) {
  if (!pass) failed++;
  console.log(`${pass ? "  ok  " : "FAIL  "} ${name}`);
}
const backlog = Object.values(ROUTE_COVERAGE).filter((c) => "skip" in c && c.skip.startsWith("not yet")).length;
console.log(`\n${cases.length - failed}/${cases.length} MCP coverage checks passed (${backlog} routes marked "not yet")`);
if (failed) {
  console.log("See AGENTS.md: give the route an entry in src/worker/mcpCoverage.ts, and a tool if assistants should use it.");
  process.exit(1);
}
