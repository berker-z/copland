-- ============================================================================
-- Handoffs (COPL-241, COPL-229; board doc orchestration, section 3).
-- ----------------------------------------------------------------------------
-- runs.handed_off: the run finished `completed` with `handoff: true`. It
-- ended its session on purpose, after writing a handoff on its story, so
-- that a fresh session carries on with the same work. It is no failure and
-- no strike. 0 for every run before this.
--
-- runs.from_handoff: the run started from a handoff, as its launcher's
-- usage says (`fromHandoff`, beside `resumed`). Null when it reported no
-- usage. task_rollup sums it as it sums resumed, so a task's spent can
-- tell cold, resumed and handed-off runs apart (COPL-190). The rollup's
-- refresh trigger is 0038's with the one column added; no backfill, since
-- every run so far counts 0.
-- ============================================================================

ALTER TABLE runs ADD COLUMN handed_off INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN from_handoff INTEGER;
ALTER TABLE task_rollup ADD COLUMN from_handoff INTEGER NOT NULL DEFAULT 0;

DROP TRIGGER task_rollup_refresh;

CREATE TRIGGER task_rollup_refresh INSTEAD OF INSERT ON task_rollup_refresh
BEGIN
  -- The difference, onto each live ancestor: up from its parent while the
  -- task and each parent above it are live (a deleted one counts nowhere).
  UPDATE task_rollup
     SET done = task_rollup.done + d.done, total = task_rollup.total + d.total, runs = task_rollup.runs + d.runs, resumed = task_rollup.resumed + d.resumed,
         from_handoff = task_rollup.from_handoff + d.from_handoff,
         input_tokens = task_rollup.input_tokens + d.input_tokens, output_tokens = task_rollup.output_tokens + d.output_tokens,
         cache_read_tokens = task_rollup.cache_read_tokens + d.cache_read_tokens, cache_write_tokens = task_rollup.cache_write_tokens + d.cache_write_tokens,
         cost_usd = task_rollup.cost_usd + d.cost_usd, turns = task_rollup.turns + d.turns, duration_ms = task_rollup.duration_ms + d.duration_ms
    FROM (SELECT l.done - coalesce(r.done, 0) AS done, l.total - coalesce(r.total, 0) AS total,
                 l.runs - coalesce(r.runs, 0) AS runs, l.resumed - coalesce(r.resumed, 0) AS resumed,
                 l.from_handoff - coalesce(r.from_handoff, 0) AS from_handoff,
                 l.input_tokens - coalesce(r.input_tokens, 0) AS input_tokens,
                 l.output_tokens - coalesce(r.output_tokens, 0) AS output_tokens,
                 l.cache_read_tokens - coalesce(r.cache_read_tokens, 0) AS cache_read_tokens,
                 l.cache_write_tokens - coalesce(r.cache_write_tokens, 0) AS cache_write_tokens,
                 l.cost_usd - coalesce(r.cost_usd, 0) AS cost_usd, l.turns - coalesce(r.turns, 0) AS turns,
                 l.duration_ms - coalesce(r.duration_ms, 0) AS duration_ms
            FROM (SELECT t.id,
                         CASE WHEN k.children THEN k.done ELSE (t.level IS NOT 'milestone' AND s.category = 'done') END AS done,
                         CASE WHEN k.children THEN k.total ELSE (t.level IS NOT 'milestone' AND s.category != 'cancelled') END AS total,
                         k.runs + o.runs AS runs, k.resumed + o.resumed AS resumed, k.from_handoff + o.from_handoff AS from_handoff,
                         k.input_tokens + o.input_tokens AS input_tokens, k.output_tokens + o.output_tokens AS output_tokens,
                         k.cache_read_tokens + o.cache_read_tokens AS cache_read_tokens,
                         k.cache_write_tokens + o.cache_write_tokens AS cache_write_tokens,
                         k.cost_usd + o.cost_usd AS cost_usd, k.turns + o.turns AS turns, k.duration_ms + o.duration_ms AS duration_ms
                    FROM tasks t JOIN stages s ON s.id = t.stage_id,
                         (SELECT count(*) AS children, coalesce(sum(r.done), 0) AS done, coalesce(sum(r.total), 0) AS total,
                                 coalesce(sum(r.runs), 0) AS runs, coalesce(sum(r.resumed), 0) AS resumed, coalesce(sum(r.from_handoff), 0) AS from_handoff,
                                 coalesce(sum(r.input_tokens), 0) AS input_tokens, coalesce(sum(r.output_tokens), 0) AS output_tokens,
                                 coalesce(sum(r.cache_read_tokens), 0) AS cache_read_tokens,
                                 coalesce(sum(r.cache_write_tokens), 0) AS cache_write_tokens,
                                 total(r.cost_usd) AS cost_usd, coalesce(sum(r.turns), 0) AS turns,
                                 coalesce(sum(r.duration_ms), 0) AS duration_ms
                            FROM tasks c LEFT JOIN task_rollup r ON r.task_id = c.id
                           WHERE c.parent_id = NEW.task_id AND c.deleted_at IS NULL) AS k,
                         (SELECT count(*) AS runs, coalesce(sum(resumed), 0) AS resumed, coalesce(sum(from_handoff), 0) AS from_handoff,
                                 coalesce(sum(input_tokens), 0) AS input_tokens, coalesce(sum(output_tokens), 0) AS output_tokens,
                                 coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens,
                                 coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
                                 total(cost_usd) AS cost_usd, coalesce(sum(turns), 0) AS turns,
                                 coalesce(sum(duration_ms), 0) AS duration_ms
                            FROM runs WHERE task_id = NEW.task_id AND input_tokens IS NOT NULL) AS o
                   WHERE t.id = NEW.task_id) AS l
            LEFT JOIN task_rollup r ON r.task_id = l.id) AS d
   WHERE (d.done OR d.total OR d.runs OR d.resumed OR d.from_handoff OR d.input_tokens OR d.output_tokens OR d.cache_read_tokens
          OR d.cache_write_tokens OR d.cost_usd OR d.turns OR d.duration_ms)
     AND task_rollup.task_id IN (
           WITH RECURSIVE up(id) AS (
             SELECT parent_id FROM tasks WHERE id = NEW.task_id AND deleted_at IS NULL AND parent_id IS NOT NULL
             UNION
             SELECT t.parent_id FROM up JOIN tasks t ON t.id = up.id WHERE t.deleted_at IS NULL AND t.parent_id IS NOT NULL)
           SELECT id FROM up);

  -- Then the task's own row, worked out the same way.
  INSERT INTO task_rollup (task_id, children, done, total, runs, resumed, from_handoff, input_tokens, output_tokens,
                           cache_read_tokens, cache_write_tokens, cost_usd, turns, duration_ms)
  SELECT t.id, k.children,
         CASE WHEN k.children THEN k.done ELSE (t.level IS NOT 'milestone' AND s.category = 'done') END,
         CASE WHEN k.children THEN k.total ELSE (t.level IS NOT 'milestone' AND s.category != 'cancelled') END,
         k.runs + o.runs, k.resumed + o.resumed, k.from_handoff + o.from_handoff, k.input_tokens + o.input_tokens, k.output_tokens + o.output_tokens,
         k.cache_read_tokens + o.cache_read_tokens, k.cache_write_tokens + o.cache_write_tokens,
         k.cost_usd + o.cost_usd, k.turns + o.turns, k.duration_ms + o.duration_ms
    FROM tasks t JOIN stages s ON s.id = t.stage_id,
         (SELECT count(*) AS children, coalesce(sum(r.done), 0) AS done, coalesce(sum(r.total), 0) AS total,
                 coalesce(sum(r.runs), 0) AS runs, coalesce(sum(r.resumed), 0) AS resumed, coalesce(sum(r.from_handoff), 0) AS from_handoff,
                 coalesce(sum(r.input_tokens), 0) AS input_tokens, coalesce(sum(r.output_tokens), 0) AS output_tokens,
                 coalesce(sum(r.cache_read_tokens), 0) AS cache_read_tokens,
                 coalesce(sum(r.cache_write_tokens), 0) AS cache_write_tokens,
                 total(r.cost_usd) AS cost_usd, coalesce(sum(r.turns), 0) AS turns,
                 coalesce(sum(r.duration_ms), 0) AS duration_ms
            FROM tasks c LEFT JOIN task_rollup r ON r.task_id = c.id
           WHERE c.parent_id = NEW.task_id AND c.deleted_at IS NULL) AS k,
         (SELECT count(*) AS runs, coalesce(sum(resumed), 0) AS resumed, coalesce(sum(from_handoff), 0) AS from_handoff,
                 coalesce(sum(input_tokens), 0) AS input_tokens, coalesce(sum(output_tokens), 0) AS output_tokens,
                 coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens,
                 coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
                 total(cost_usd) AS cost_usd, coalesce(sum(turns), 0) AS turns,
                 coalesce(sum(duration_ms), 0) AS duration_ms
            FROM runs WHERE task_id = NEW.task_id AND input_tokens IS NOT NULL) AS o
   WHERE t.id = NEW.task_id
      ON CONFLICT (task_id) DO UPDATE
     SET children = excluded.children, done = excluded.done, total = excluded.total, runs = excluded.runs,
         resumed = excluded.resumed, from_handoff = excluded.from_handoff, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
         cache_read_tokens = excluded.cache_read_tokens, cache_write_tokens = excluded.cache_write_tokens,
         cost_usd = excluded.cost_usd, turns = excluded.turns, duration_ms = excluded.duration_ms
   WHERE children != excluded.children OR done != excluded.done OR total != excluded.total OR runs != excluded.runs
      OR resumed != excluded.resumed OR from_handoff != excluded.from_handoff OR input_tokens != excluded.input_tokens OR output_tokens != excluded.output_tokens
      OR cache_read_tokens != excluded.cache_read_tokens OR cache_write_tokens != excluded.cache_write_tokens
      OR cost_usd != excluded.cost_usd OR turns != excluded.turns OR duration_ms != excluded.duration_ms;
END;

DROP TRIGGER runs_rollup_update;

CREATE TRIGGER runs_rollup_update AFTER UPDATE OF task_id, input_tokens, output_tokens, cache_read_tokens,
                                              cache_write_tokens, cost_usd, turns, duration_ms, resumed, from_handoff ON runs
  WHEN OLD.task_id IS NOT NULL OR NEW.task_id IS NOT NULL
BEGIN
  INSERT INTO task_rollup_refresh (task_id) SELECT OLD.task_id UNION SELECT NEW.task_id;
END;
