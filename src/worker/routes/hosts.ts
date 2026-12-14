/* ============================================================================
   Where each agent runs (COPL-135; migrations/0036_agent_hosts.sql,
   domain/hosts.ts).
   ----------------------------------------------------------------------------
     PUT /api/hosts/self                    { hostname, version, capabilities } → { host }
     PUT /api/agents/:id/hosts/:hostname    { on } → { hosts, askedToHandOff }: the owner's switch (COPL-263)

   An agent's daemon reports the machine it runs on, with the agent's own
   token, at startup and whenever any of it changes: the hostname, the box's
   version, and its capabilities (the runtimes on its PATH and logged in; for
   each board repo, whether this machine can clone and push). One row per
   agent and hostname, replaced on each report; the first report's time is
   kept. Only an agent's own token reports: a session, a person's token and a
   run's secret are refused (a run reports nothing about the machine; its
   launcher names the host on POST /api/runs instead). The body is checked
   and bounded (parseHostReport), and an agent keeps at most MAX_HOSTS: a
   new one past that drops the one quiet the longest.

   The owner reads them on the agent's page (GET /api/agents, agentHosts
   below), each with whether a socket from it is live right now, and the
   flag for one agent live on two hosts at once (live.ts liveHosts).

   Which box runs the agent is the owner's choice (COPL-263,
   migrations/0046_host_switch.sql): every box is off until they turn it
   on, and turning one on turns the agent's others off in the same write,
   so at most one is on. Only the owner switches, from the app or with
   their own token, never the agent. The agent hears it on its socket
   ("agents"), so its daemons read the switch again at once: on GET
   /api/me, which says whether the box its request names (HOST_HEADER) is
   on, and on the report's answer here. A box that is off is held, and
   POST /api/runs refuses an agent's run from it (hostIsOn).
   ========================================================================== */

import { liveOnTwoHosts, MAX_HOSTS, parseHostname, parseHostReport, type HostCapabilities } from "@/domain/hosts";
import { BOX_OFF_GRACE_MS } from "@/domain/runs";
import type { AgentHost, Viewer } from "@/domain/types";
import type { Env } from "../env";
import { badRequest, forbidden, json, notFound, nowIso, readJson } from "../http";
import { liveHosts, type Changes } from "../live";

interface HostRow {
  user_id: string;
  hostname: string;
  version: string;
  capabilities: string;
  first_reported_at: string;
  last_reported_at: string;
  enabled: number;
}

const toHost = (row: HostRow, live: boolean): AgentHost => ({
  hostname: row.hostname,
  version: row.version,
  capabilities: JSON.parse(row.capabilities) as HostCapabilities,
  firstReportedAt: row.first_reported_at,
  lastReportedAt: row.last_reported_at,
  live,
  on: row.enabled === 1,
});

/** PUT /api/hosts/self: the agent's daemon says where it runs. See the header. */
export async function putOwnHost(request: Request, env: Env, viewer: Viewer, changes: Changes): Promise<Response> {
  const access = viewer.access;
  if (!access || !viewer.agent) throw forbidden("A host is reported by an agent's daemon, with the agent's own token");
  if (access.runId) throw forbidden("A run's secret reports no host; its launcher names it on POST /api/runs");
  const parsed = parseHostReport(await readJson(request));
  if (!parsed.ok) throw badRequest(parsed.problem);
  const { hostname, version, capabilities } = parsed.report;
  const db = env.DB;
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO agent_hosts (user_id, hostname, version, capabilities, first_reported_at, last_reported_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT (user_id, hostname) DO UPDATE SET
           version = excluded.version, capabilities = excluded.capabilities, last_reported_at = excluded.last_reported_at`,
      )
      .bind(viewer.user.id, hostname, version, JSON.stringify(capabilities), now),
    /* Bounded: past MAX_HOSTS, the ones quiet the longest go. */
    db
      .prepare(
        `DELETE FROM agent_hosts WHERE user_id = ?1 AND hostname NOT IN
           (SELECT hostname FROM agent_hosts WHERE user_id = ?1 ORDER BY last_reported_at DESC, hostname LIMIT ?2)`,
      )
      .bind(viewer.user.id, MAX_HOSTS),
  ]);
  /* The agent's page is its owner's. */
  changes.notify([viewer.agent.owner.id], "agents");
  const row = await db
    .prepare(`SELECT * FROM agent_hosts WHERE user_id = ?1 AND hostname = ?2`)
    .bind(viewer.user.id, hostname)
    .first<HostRow>();
  if (!row) throw new Error("Host upsert reported success but no row");
  /* The answer says whether this box is on, so a daemon that just reported knows. */
  const { live: _live, ...host } = toHost(row, false);
  return json({ host });
}

/**
 * An owner's agents' hosts, by agent: what each reported, the latest first,
 * with whether it is live now, and whether the agent is live on two hosts at
 * once. One read for the rows and one hub call per agent (liveHosts). A host
 * live but never reported (a daemon that names its socket but hasn't
 * reported yet) counts for the flag without a row of its own.
 */
export async function agentHosts(
  env: Env,
  ownerId: string,
  agentIds: string[],
): Promise<Map<string, { hosts: AgentHost[]; liveOnTwoHosts: boolean }>> {
  const [{ results }, live] = await Promise.all([
    env.DB.prepare(
      `SELECT h.* FROM agent_hosts h JOIN users u ON u.id = h.user_id
        WHERE u.owner_id = ?1 ORDER BY h.last_reported_at DESC, h.hostname`,
    )
      .bind(ownerId)
      .all<HostRow>(),
    liveHosts(env, agentIds),
  ]);
  return new Map(
    agentIds.map((id) => {
      const on = live.get(id) ?? [];
      return [
        id,
        {
          hosts: results.filter((r) => r.user_id === id).map((r) => toHost(r, on.includes(r.hostname))),
          liveOnTwoHosts: liveOnTwoHosts(on),
        },
      ];
    }),
  );
}

/**
 * Whether an agent's box is on (COPL-263). False for a box that never
 * reported, and for no hostname at all (a launcher too old to name one).
 */
export async function hostIsOn(db: D1Database, agentId: string, hostname: string | null): Promise<boolean> {
  if (!hostname) return false;
  const row = await db
    .prepare(`SELECT enabled FROM agent_hosts WHERE user_id = ?1 AND hostname = ?2`)
    .bind(agentId, hostname)
    .first<{ enabled: number }>();
  return row?.enabled === 1;
}

/**
 * PUT /api/agents/:id/hosts/:hostname { on }: the owner turns one of their
 * agent's boxes on, and the agent's others off in the same write, or turns
 * it off. :id is the agent's id or its name ("dev" for @sam/dev). From the
 * app or the owner's own token (mine(null) keeps agents out). The agent
 * hears it on its socket, so its daemons read the switch at once, and the
 * owner's tabs refetch. The agent's supervised runs going on a box that
 * goes off are asked to hand off (COPL-264): told once through their
 * heartbeat's news (POST /api/runs/current/news), and past BOX_OFF_GRACE_MS
 * GET /api/runs/:id tells their daemon to stop them. Turning a box back on
 * withdraws the ask for its runs. Answers with the agent's boxes as GET
 * /api/agents has them, and how many runs were asked to hand off.
 */
export async function putAgentHost(
  request: Request,
  env: Env,
  viewer: Viewer,
  agent: string,
  hostname: string,
  changes: Changes,
): Promise<Response> {
  if (viewer.agent) throw forbidden("Only an agent's owner turns its boxes on or off");
  const body = await readJson(request);
  if (typeof body.on !== "boolean") throw badRequest("`on` must be true or false");
  const db = env.DB;
  const found = await db
    .prepare(
      `SELECT u.id FROM users u JOIN agents a ON a.user_id = u.id
        WHERE u.owner_id = ?1 AND u.disabled_at IS NULL AND (u.id = ?2 OR a.name = ?3)`,
    )
    .bind(viewer.user.id, agent, agent.replace(/^@?[^/]*\//, "").toLowerCase())
    .first<{ id: string }>();
  if (!found) throw notFound("No such agent of yours");
  const name = parseHostname(decodeURIComponent(hostname));
  const exists =
    name && (await db.prepare(`SELECT 1 FROM agent_hosts WHERE user_id = ?1 AND hostname = ?2`).bind(found.id, name).first());
  if (!exists) throw notFound("That agent has no box by that name; a box is listed once its daemon reports");
  /* The agent's runs going on a box that goes off are asked to hand off (COPL-264), and stopped by
     their daemon past the grace; on, it is the other boxes that go off, and this one's runs keep going. */
  const now = new Date();
  const ask = db
    .prepare(
      `UPDATE runs SET handoff_asked_at = ?3, stop_at = ?4, handoff_told_at = NULL
        WHERE user_id = ?1 AND status = 'running' AND kind = 'supervised' AND handoff_asked_at IS NULL
          AND ${body.on ? "host IN (SELECT hostname FROM agent_hosts WHERE user_id = ?1 AND enabled = 1 AND hostname != ?2)" : "host = ?2"}`,
    )
    .bind(found.id, name, now.toISOString(), new Date(now.getTime() + BOX_OFF_GRACE_MS).toISOString());
  /* One on per agent: on is this one alone, off is this one off. */
  const [asked] = await db.batch(
    body.on
      ? [
          ask,
          /* Back on before its runs went: the ask is withdrawn. */
          db
            .prepare(`UPDATE runs SET handoff_asked_at = NULL, stop_at = NULL, handoff_told_at = NULL WHERE user_id = ?1 AND status = 'running' AND host = ?2`)
            .bind(found.id, name),
          db.prepare(`UPDATE agent_hosts SET enabled = (hostname = ?2) WHERE user_id = ?1`).bind(found.id, name),
        ]
      : [ask, db.prepare(`UPDATE agent_hosts SET enabled = 0 WHERE user_id = ?1 AND hostname = ?2`).bind(found.id, name)],
  );
  changes.notify([found.id, viewer.user.id], "agents");
  const hosts = (await agentHosts(env, viewer.user.id, [found.id])).get(found.id)?.hosts ?? [];
  return json({ hosts, askedToHandOff: asked.meta.changes ?? 0 });
}
