import type { Db } from '../../db.js';
import { COMMAND_KINDS_SQL } from '../../ingest/codes.js';
import { periodBounds } from '../periods.js';
import { MAX_DIRTY_SPAN_MS, mergeWindows, minuteRollupFloor, recentWindow } from '../rollup-windows.js';

/**
 * Minute rollups, recomputed from raw rows with upserts so re-running a window never double-counts.
 * Each entry is one metric: a SELECT producing (app_id, bucket, metric, dims, count, sum, min, max, hist) for raw rows
 * in [$1, $2). Every SQL string here is a constant; only the window bounds are parameters.
 */
const MINUTE_SOURCES: readonly string[] = [
  // interactions: commands, context menus, entry points and message commands. No server dimension here, so the table
  // doesn't grow with commands × servers; per-server numbers come from `interactions.by_guild` below.
  `SELECT app_id, date_trunc($3, ts) AS bucket, 'interactions' AS metric,
          jsonb_build_object('kind', kind, 'command', command, 'sub', sub, 'outcome', outcome, 'context', context,
            'install', install, 'locale', locale, 'tier', member_tier) AS dims,
          sum(weight) AS count, sum(coalesce(ack_ms, 0) * weight) AS sum, min(ack_ms) AS min, max(ack_ms) AS max,
          shardlens_hist_sum(shardlens_hist_one(ack_ms, weight)) AS hist
     FROM interactions WHERE ts >= $1 AND ts < $2 AND kind IN ${COMMAND_KINDS_SQL}
    GROUP BY app_id, 2, kind, command, sub, outcome, context, install, locale, member_tier`,
  `SELECT app_id, date_trunc($3, ts), 'interactions.by_guild',
          jsonb_build_object('kind', kind, 'command', command, 'outcome', outcome, 'guild', guild_id::text),
          sum(weight), sum(coalesce(ack_ms, 0) * weight), min(ack_ms), max(ack_ms),
          shardlens_hist_sum(shardlens_hist_one(ack_ms, weight))
     FROM interactions WHERE ts >= $1 AND ts < $2 AND kind IN ${COMMAND_KINDS_SQL} AND guild_id IS NOT NULL
    GROUP BY app_id, 2, kind, command, outcome, guild_id`,
  `SELECT app_id, date_trunc($3, ts), 'interactions.autocomplete',
          jsonb_build_object('command', command, 'option', options[1]),
          sum(weight), sum(coalesce(ack_ms, 0) * weight), min(ack_ms), max(ack_ms),
          shardlens_hist_sum(shardlens_hist_one(ack_ms, weight))
     FROM interactions WHERE ts >= $1 AND ts < $2 AND kind = 8
    GROUP BY app_id, 2, command, options[1]`,
  `SELECT app_id, date_trunc($3, ts), 'components',
          jsonb_build_object('kind', kind, 'custom_id', custom_id, 'source', source_command, 'outcome', outcome,
            'guild', guild_id::text),
          sum(weight), sum(coalesce(ack_ms, 0) * weight), min(ack_ms), max(ack_ms),
          shardlens_hist_sum(shardlens_hist_one(ack_ms, weight))
     FROM interactions WHERE ts >= $1 AND ts < $2 AND kind IN (5, 6)
    GROUP BY app_id, 2, kind, custom_id, source_command, outcome, guild_id`,
  `SELECT app_id, date_trunc($3, ts), 'modals.submitted',
          jsonb_build_object('custom_id', custom_id, 'outcome', outcome),
          sum(weight), sum(coalesce(ack_ms, 0) * weight), min(ack_ms), max(ack_ms),
          shardlens_hist_sum(shardlens_hist_one(ack_ms, weight))
     FROM interactions WHERE ts >= $1 AND ts < $2 AND kind = 7
    GROUP BY app_id, 2, custom_id, outcome`,
  `SELECT app_id, date_trunc($3, ts), 'modals.shown',
          jsonb_build_object('command', coalesce(command, source_command), 'custom_id', custom_id),
          sum(weight), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM interactions WHERE ts >= $1 AND ts < $2 AND response_type = 9
    GROUP BY app_id, 2, coalesce(command, source_command), custom_id`,
  `SELECT app_id, date_trunc($3, ts), 'interactions.errors',
          jsonb_build_object('command', command, 'error_class', error_class),
          sum(weight), sum(coalesce(handler_ms, 0) * weight), min(handler_ms), max(handler_ms), NULL::integer[]
     FROM interaction_errors WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, command, error_class`,
  `SELECT app_id, date_trunc($3, ts), 'rest.calls',
          jsonb_build_object('method', method, 'route', route, 'status', status),
          sum(count * weight), sum(retries * weight), NULL::double precision, NULL::double precision,
          shardlens_hist_sum(hist)
     FROM rest_calls WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, method, route, status`,
  // Each REST window carries all four counts, mostly zero: a zero adds rows and nothing else.
  `SELECT app_id, date_trunc($3, ts), 'rest.invalid', jsonb_build_object('status', s.status),
          sum(s.n), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM rest_invalid,
          LATERAL (VALUES ('401', count401), ('403', count403), ('429', count429), ('429_shared', shared429)) AS s(status, n)
    WHERE ts >= $1 AND ts < $2 AND s.n > 0
    GROUP BY app_id, 2, s.status`,
  `SELECT app_id, date_trunc($3, ts), 'rest.ratelimits', jsonb_build_object('scope', scope, 'route', route),
          count(*), sum(retry_after), min(retry_after), max(retry_after), NULL::integer[]
     FROM rate_limits WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, scope, route`,
  `SELECT app_id, date_trunc($3, ts),
          CASE kind WHEN 1 THEN 'guild.joins' WHEN 2 THEN 'guild.leaves' ELSE 'guild.unavailable' END,
          jsonb_build_object('detected', detected_at_startup),
          count(*), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM guild_events WHERE ts >= $1 AND ts < $2 AND kind IN (1, 2, 3)
    GROUP BY app_id, 2, kind, detected_at_startup`,
  `SELECT app_id, date_trunc($3, ts), 'webhook.' || lower(type), jsonb_build_object('integration_type', integration_type),
          count(*), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM webhook_events WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, type, integration_type`,
  `SELECT app_id, date_trunc($3, ts), 'entitlements', jsonb_build_object('action', action, 'sku', sku_id::text, 'source', source),
          count(*), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM entitlements WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, action, sku_id, source`,
  `SELECT app_id, date_trunc($3, ts), 'subscriptions', jsonb_build_object('action', action, 'status', status),
          count(*), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM subscriptions WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, action, status`,
  `SELECT app_id, date_trunc($3, ts), 'custom.' || name, '{}'::jsonb,
          sum(weight), 0, NULL::double precision, NULL::double precision, NULL::integer[]
     FROM custom_events WHERE ts >= $1 AND ts < $2
    GROUP BY app_id, 2, name`,
];

type Grain = 'minute' | 'hour' | 'day';
const GRAIN_TABLE: Record<Grain, string> = { minute: 'rollup_1m', hour: 'rollup_1h', day: 'rollup_1d' };

/*
 * Most of each run's window is what the previous run already wrote. Updating a row to the values it holds still writes
 * a new row version (WAL, index entries, a dead row for vacuum), and an upsert locks the row it conflicts with, which
 * writes too, even when its WHERE then skips the update. So a recomputed row `s` that matches the stored one is left
 * out before the INSERT, and one that reaches it is updated only if a figure differs (another run may have written it
 * in between).
 *
 * The stored row is looked up by a subquery per row, not a join: as an anti-join the planner may read the whole table
 * (all of `rollup_1h`, every minute) where a primary-key probe per row reads a few pages.
 */
const CHANGED = (table: string) => `(
  SELECT (o.dims, o.count, o.sum, o.min, o.max, o.hist) IS NOT DISTINCT FROM (s.dims, s.count, s.sum, s.min, s.max, s.hist)
    FROM ${table} o WHERE (o.app_id, o.metric, o.dims_hash, o.bucket) = (s.app_id, s.metric, s.dims_hash, s.bucket)
) IS NOT TRUE`;
/** For an `INSERT INTO <rollup table> AS r`. */
const UPSERT = `ON CONFLICT (app_id, metric, dims_hash, bucket) DO UPDATE
  SET dims = EXCLUDED.dims, count = EXCLUDED.count, sum = EXCLUDED.sum, min = EXCLUDED.min, max = EXCLUDED.max,
      hist = EXCLUDED.hist
  WHERE (r.dims, r.count, r.sum, r.min, r.max, r.hist)
        IS DISTINCT FROM (EXCLUDED.dims, EXCLUDED.count, EXCLUDED.sum, EXCLUDED.min, EXCLUDED.max, EXCLUDED.hist)`;

/** Statements that failed on their data, as `metric grain from–to`. */
type Skipped = string[];

/**
 * Runs one rollup statement. A row the database can't aggregate (a sum that overflows, say) skips that statement and
 * is reported, instead of stopping every metric after it, for every app, on every run. Other errors (the database is
 * down) still fail the run.
 */
async function isolated(skipped: Skipped | undefined, what: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (!skipped || typeof code !== 'string' || !code.startsWith('22')) throw error;
    skipped.push(what);
  }
}

const span = (from: Date, to: Date) => `${from.toISOString()}–${to.toISOString()}`;

async function rollupFromRaw(db: Db, grain: Grain, from: Date, to: Date, skipped?: Skipped): Promise<void> {
  for (const [i, source] of MINUTE_SOURCES.entries()) {
    await isolated(skipped, `source ${i} by ${grain} ${span(from, to)}`, () =>
      db.query(
        `INSERT INTO ${GRAIN_TABLE[grain]} AS r (app_id, bucket, metric, dims_hash, dims, count, sum, min, max, hist)
         SELECT s.app_id, s.bucket, s.metric, s.dims_hash, s.dims, s.count, s.sum, s.min, s.max, s.hist
           FROM (SELECT *, sha256(convert_to(dims::text, 'UTF8')) AS dims_hash
                   FROM (${source}) AS q(app_id, bucket, metric, dims, count, sum, min, max, hist)) AS s
          WHERE ${CHANGED(GRAIN_TABLE[grain])}
         ${UPSERT}`,
        [from, to, grain],
      ),
    );
  }
}

async function cascade(db: Db, grain: 'hour' | 'day', from: Date, to: Date, skipped?: Skipped): Promise<void> {
  const table = grain === 'hour' ? 'rollup_1h' : 'rollup_1d';
  await isolated(skipped, `minutes into ${grain}s ${span(from, to)}`, () =>
    db.query(
      `INSERT INTO ${table} AS r (app_id, bucket, metric, dims_hash, dims, count, sum, min, max, hist)
       SELECT * FROM (
         SELECT app_id, date_trunc('${grain}', bucket) AS bucket, metric, dims_hash, (array_agg(dims))[1] AS dims,
                sum(count) AS count, sum(sum) AS sum, min(min) AS min, max(max) AS max, shardlens_hist_sum(hist) AS hist
           FROM rollup_1m WHERE bucket >= $1 AND bucket < $2
          GROUP BY app_id, date_trunc('${grain}', bucket), metric, dims_hash) AS s
        WHERE ${CHANGED(table)}
       ${UPSERT}`,
      [from, to],
    ),
  );
}

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** The longest raw retention of any app: raw partitions are shared, so they are kept that long. */
export async function rawRetentionDays(db: Db): Promise<number> {
  const res = await db.query<{ days: number | null }>('SELECT max(raw_retention_days) AS days FROM apps');
  return res.rows[0]?.days ?? 35;
}

/** The days in [from, to) (UTC midnights) less those in `except`, as runs of consecutive days. */
function dayRanges(from: number, to: number, except: ReadonlySet<number>): [number, number][] {
  const days: [number, number][] = [];
  for (let day = from; day < to; day += DAY) if (!except.has(day)) days.push([day, day + DAY]);
  return mergeWindows(days);
}

/**
 * Recomputes the days in [from, to) for every group: from minute rows where minute rollups still exist, and straight
 * from raw rows before that while they are retained.
 */
async function rollupDays(
  db: Db,
  from: number,
  to: number,
  now: Date,
  rawDays: number,
  skipped: Skipped | undefined,
): Promise<void> {
  const minuteFloor = minuteRollupFloor(now);
  const rawFloor = floorTo(now.getTime(), DAY) - (rawDays - 1) * DAY;
  if (to > minuteFloor) await cascade(db, 'day', new Date(Math.max(from, minuteFloor)), new Date(to), skipped);
  if (from < minuteFloor && Math.min(to, minuteFloor) > rawFloor) {
    const window = [new Date(Math.max(from, rawFloor)), new Date(Math.min(to, minuteFloor))] as const;
    await rollupFromRaw(db, 'day', ...window, skipped);
  }
}

/**
 * Recomputes rollups for [from, to): minute rows where minute rollups still exist (last 14 days), then each whole
 * hour and day either from those minutes or, for older periods, straight from raw rows while they are retained.
 * Periods older than raw retention are left alone, so a recompute never shrinks a rollup. Days in `later` are left
 * for the caller.
 */
export async function backfillRollups(
  db: Db,
  from: Date,
  to: Date,
  now = new Date(),
  rawDays?: number,
  skipped?: Skipped,
  later: ReadonlySet<number> = new Set(),
): Promise<void> {
  const keepRaw = rawDays ?? (await rawRetentionDays(db));
  const minuteFloor = minuteRollupFloor(now);
  const rawFloor = floorTo(now.getTime(), DAY) - (keepRaw - 1) * DAY;
  const start = from.getTime();
  const end = to.getTime();
  if (end > minuteFloor) await rollupFromRaw(db, 'minute', new Date(Math.max(start, minuteFloor)), to, skipped);
  const hourFrom = floorTo(start, HOUR);
  const hourTo = floorTo(end - 1, HOUR) + HOUR;
  if (hourTo > minuteFloor) {
    await cascade(db, 'hour', new Date(Math.max(hourFrom, minuteFloor)), new Date(hourTo), skipped);
  }
  if (hourFrom < minuteFloor && Math.min(hourTo, minuteFloor) > rawFloor) {
    const window = [new Date(Math.max(hourFrom, rawFloor)), new Date(Math.min(hourTo, minuteFloor))] as const;
    await rollupFromRaw(db, 'hour', ...window, skipped);
  }
  for (const [dayFrom, dayTo] of dayRanges(floorTo(start, DAY), floorTo(end - 1, DAY) + DAY, later)) {
    await rollupDays(db, dayFrom, dayTo, now, keepRaw, skipped);
  }
}

/**
 * The every-minute rollup run: recent minutes plus minutes marked dirty by late events (merged into ranges and capped
 * per run), then the hours and days they belong to, so hourly charts are at most a minute behind. `since` is when the
 * previous run started ({@link recentWindow}).
 *
 * With `days: false` a run records today in `rollup_days_behind` and leaves its daily rollups as they are. A run with
 * `days` (the default) recomputes each recorded day whole once its own minutes are written, then forgets the day.
 *
 * Dirty marks are taken at the start: a late event committed while this run works marks its minute again for the
 * next run, instead of having its mark deleted by this one. Marks of a run that fails are put back.
 */
export async function runRollups(
  db: Db,
  now = new Date(),
  opts: { since?: Date | undefined; days?: boolean | undefined } = {},
): Promise<{ windows: number; skipped: string[] }> {
  const refresh = opts.days ?? true;
  const { from: recentFrom, end } = recentWindow(now, opts.since);
  const claimed = await db.query<{ app_id: string; bucket: Date }>(
    `DELETE FROM dirty_buckets WHERE bucket IN (
       SELECT DISTINCT bucket FROM dirty_buckets WHERE bucket < $1 ORDER BY bucket LIMIT $2
     ) RETURNING app_id, bucket`,
    [new Date(recentFrom), MAX_DIRTY_SPAN_MS / MINUTE],
  );
  const late: [number, number][] = claimed.rows.map(({ bucket }) => {
    const start = floorTo(bucket.getTime(), MINUTE);
    return [start, start + MINUTE];
  });
  // Newest first: what the dashboard shows now doesn't wait behind old history.
  const windows = mergeWindows([[recentFrom, end], ...late]).reverse();
  const skipped: string[] = [];
  try {
    const rawDays = await rawRetentionDays(db);
    const today = floorTo(now.getTime(), DAY);
    let behind: number[] = [];
    if (refresh) {
      const res = await db.query<{ day: Date }>('SELECT day FROM rollup_days_behind');
      behind = res.rows.map((r) => r.day.getTime());
    } else {
      // Recorded first, so a run that fails partway has left nothing behind unrecorded.
      await db.query('INSERT INTO rollup_days_behind (day) VALUES ($1) ON CONFLICT DO NOTHING', [new Date(today)]);
    }
    // Those it refreshes are recomputed whole after the windows, once their minutes are written.
    const later = new Set(refresh ? behind : [today]);
    for (const [from, to] of windows) {
      await backfillRollups(db, new Date(from), new Date(to), now, rawDays, skipped, later);
    }
    if (behind.length > 0) {
      for (const [from, to] of mergeWindows(behind.map((d): [number, number] => [d, d + DAY]))) {
        await rollupDays(db, from, to, now, rawDays, skipped);
      }
      await db.query('DELETE FROM rollup_days_behind WHERE day = ANY($1::timestamptz[])', [
        behind.map((d) => new Date(d)),
      ]);
    }
  } catch (error) {
    if (claimed.rows.length > 0) {
      await db
        .query(
          `INSERT INTO dirty_buckets (app_id, bucket) SELECT * FROM unnest($1::bigint[], $2::timestamptz[])
           ON CONFLICT DO NOTHING`,
          [claimed.rows.map((r) => r.app_id), claimed.rows.map((r) => r.bucket)],
        )
        .catch(() => undefined);
    }
    throw error;
  }
  return { windows: windows.length, skipped };
}

/**
 * Unique-user counts for every live salt period: daily counts and new users per scope, counts for the ISO weeks that
 * lie wholly inside the period, and the whole-period count. Rows are rewritten each run until the salt is destroyed,
 * when the last run marks them final; a final row is never written again.
 *
 * A week that spans two periods gets no count: the same person has a different hash in each, so the users of the two
 * parts can't be told apart.
 */
export async function runUniques(db: Db, appId?: string, onlyPeriod?: string, final = false): Promise<void> {
  const periods = await db.query<{ app_id: string; period: string }>(
    `SELECT app_id, period FROM salts
      WHERE secret IS NOT NULL AND ($1::bigint IS NULL OR app_id = $1) AND ($2::text IS NULL OR period = $2)`,
    [appId ?? null, onlyPeriod ?? null],
  );
  for (const { app_id, period } of periods.rows) {
    const bounds = periodBounds(period);
    if (!bounds) continue;
    const params = [app_id, period, final];
    // Day grain, with new users (first day seen in the period).
    await db.query(
      `INSERT INTO unique_counts (app_id, grain, start_day, scope, scope_key, users, new_users, final)
       SELECT u.app_id, 'day', u.day, u.scope, u.scope_key, count(*),
              count(*) FILTER (WHERE f.first_day = u.day), $3
         FROM uniques u
         JOIN (SELECT scope, scope_key, user_hash, min(day) AS first_day FROM uniques
                WHERE app_id = $1 AND period = $2 AND scope IN ('global', 'command')
                GROUP BY scope, scope_key, user_hash) f
           ON f.scope = u.scope AND f.scope_key = u.scope_key AND f.user_hash = u.user_hash
        WHERE u.app_id = $1 AND u.period = $2 AND u.scope IN ('global', 'command')
        GROUP BY u.app_id, u.day, u.scope, u.scope_key
       ON CONFLICT (app_id, grain, start_day, scope, scope_key) DO UPDATE
         SET users = EXCLUDED.users, new_users = EXCLUDED.new_users, final = EXCLUDED.final
         WHERE NOT unique_counts.final
           AND (unique_counts.users, unique_counts.new_users, unique_counts.final)
               IS DISTINCT FROM (EXCLUDED.users, EXCLUDED.new_users, EXCLUDED.final)`,
      params,
    );
    const start = new Date(bounds.start).toISOString().slice(0, 10);
    const end = new Date(bounds.end).toISOString().slice(0, 10);
    // ISO weeks wholly inside the period (global only).
    await db.query(
      `INSERT INTO unique_counts (app_id, grain, start_day, scope, scope_key, users, new_users, final)
       SELECT app_id, 'week', date_trunc('week', day)::date, scope, scope_key, count(DISTINCT user_hash), 0, $3
         FROM uniques WHERE app_id = $1 AND period = $2 AND scope = 'global'
        GROUP BY app_id, date_trunc('week', day), scope, scope_key
       HAVING date_trunc('week', day)::date >= $4::date AND date_trunc('week', day)::date + 7 <= $5::date
       ON CONFLICT (app_id, grain, start_day, scope, scope_key) DO UPDATE
         SET users = EXCLUDED.users, final = EXCLUDED.final
         WHERE NOT unique_counts.final
           AND (unique_counts.users, unique_counts.final) IS DISTINCT FROM (EXCLUDED.users, EXCLUDED.final)`,
      [...params, start, end],
    );
    // Whole period, by the scopes ingest writes (older versions also wrote `locale` and `install`, which nothing reads).
    await db.query(
      `INSERT INTO unique_counts (app_id, grain, start_day, scope, scope_key, users, new_users, final)
       SELECT app_id, 'month', $4::date, scope, scope_key, count(DISTINCT user_hash), 0, $3
         FROM uniques WHERE app_id = $1 AND period = $2 AND scope IN ('global', 'command', 'guild')
        GROUP BY app_id, scope, scope_key
       ON CONFLICT (app_id, grain, start_day, scope, scope_key) DO UPDATE
         SET users = EXCLUDED.users, final = EXCLUDED.final
         WHERE NOT unique_counts.final
           AND (unique_counts.users, unique_counts.final) IS DISTINCT FROM (EXCLUDED.users, EXCLUDED.final)`,
      [...params, start],
    );
  }
}
