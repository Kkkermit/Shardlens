import { BUCKETS } from '@shardlens/core';
import { type AnyBulkWriteOperation, Binary, type Collection } from 'mongodb';
import { type DirtyBucketDoc, dimsKey, type RollupDoc, rollupId } from './collections.js';
import type { Mongo } from './connect.js';
import { realSum, type WeightRows } from './query/real-sums.js';
import { type Grain, ROLLUP_SOURCES, type SourceRow, sumHistograms } from './rollup-sources.js';

/*
 * The rollup job on MongoDB, as PostgreSQL's (`postgres/rollups.ts`) gives it: the same windows, metrics, dimensions
 * and figures, UTC buckets. Without transactions or row locks, every write here is a recompute that replaces what it
 * covers: a bucket's documents have deterministic IDs (`rollupId`), are replaced whole, and documents a recompute no
 * longer produces are deleted, so running a window again, after a crash or not, leaves it right.
 *
 * Most of each run's window is what the previous run already wrote, so a document is written only when the recompute
 * differs from what is stored, and hours and days are recomputed only for the groups whose minutes (or hours) were
 * written or deleted: the rest of the hour or day hasn't changed. PostgreSQL recomputes the whole hour and day of every
 * window from minutes on the server; here that would read every group of the day each minute, over the network.
 *
 * Carrying up only what changed would leave an hour or day wrong for good if a run stopped between writing minutes and
 * carrying them up, since the next run finds those minutes as they should be. A run's minutes stay marked until it
 * finishes (`DirtyBucketDoc`), so the next run carries every group of a minute that was marked when it started up to
 * its hour and day, changed or not. A backfill, which nothing marks, carries up every group it covers.
 */

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Most late-event history one run recomputes; the rest stays marked for the next run. */
const MAX_DIRTY_SPAN_MS = 6 * HOUR;
/**
 * Ingest marks an event's minute dirty only when it arrives more than 2 minutes late (`LATE_MS` in ingest/write.ts).
 * Anything newer must be inside the next run's recent window, however long after its arrival that run starts.
 */
const NOT_MARKED_MS = 2 * MINUTE;
/** Every run recomputes at least this much recent history, whether or not anything was marked. */
const RECENT_MS = 5 * MINUTE;
/** A recent window never reaches further back than this; older history relies on dirty marks. */
const MAX_RECENT_MS = HOUR;
/** Minute rollups are kept 14 days; whole days from this many days back are certain to have all of theirs. */
const MINUTE_RETENTION_DAYS = 13;
/** Most single-event history one recompute reads at once, by grain: a backfill goes through its range in pieces. */
const CHUNK_MS: Record<Grain, number> = { minute: 6 * HOUR, hour: 7 * DAY, day: 31 * DAY };
/** Histogram buckets are int4 on PostgreSQL, which keeps a full one at the maximum. */
const INT4_MAX = 2_147_483_647;
/** The `appId` of a minute a run has started on (`DirtyBucketDoc`). */
const RUN_MARK = '';

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;
const span = (from: number, to: number) => `${new Date(from).toISOString()}–${new Date(to).toISOString()}`;

/** A rollup document's identity: what a recompute touched. `bucket` in epoch ms. */
interface Key {
  appId: string;
  metric: string;
  dimsKey: string;
  bucket: number;
}
const keyString = (k: Key) => `${k.appId}\0${k.metric}\0${k.bucket}\0${k.dimsKey}`;
const keyOf = (d: Pick<RollupDoc, 'appId' | 'metric' | 'dimsKey' | 'bucket'>): Key => ({
  appId: d.appId,
  metric: d.metric,
  dimsKey: d.dimsKey,
  bucket: d.bucket.getTime(),
});

/** What a recompute hands the grain above it. */
interface Touched {
  /** Documents it wrote or deleted. */
  readonly written: readonly Key[];
  /** Documents it left as they were, to be carried up all the same (a run that wrote them may not have). */
  readonly recheck: readonly Key[];
}
const NOTHING: Touched = { written: [], recheck: [] };

/** Whether a minute's groups are carried up whether or not they changed, by its start in epoch ms. */
type Recheck = (minute: number) => boolean;

/** Statements that failed on their data, as `what grain from–to`. */
type Skipped = string[];

/** An app, and where its single events are complete from: they are kept for its raw retention. */
interface AppRetention {
  appId: string;
  rawFloor: number;
}

function grainCollection(m: Mongo, grain: Grain): Collection<RollupDoc> {
  return grain === 'minute' ? m.c.rollup1m : grain === 'hour' ? m.c.rollup1h : m.c.rollup1d;
}

const finite = (d: RollupDoc) => [d.count, d.sum, d.min ?? 0, d.max ?? 0].every(Number.isFinite);

/**
 * Whether two values are stored alike: fields in the same order (as MongoDB compares embedded documents), a field
 * left out differing from one that is there, and numbers by value.
 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (a instanceof Binary || b instanceof Binary) {
    return a instanceof Binary && b instanceof Binary && a.toString('hex') === b.toString('hex');
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const x = Object.entries(a);
  const y = Object.entries(b);
  return x.length === y.length && x.every(([k, v], i) => k === y[i]?.[0] && same(v, y[i]?.[1]));
}

/**
 * A histogram as stored: whole numbers (a sum may come back as a 64-bit integer), each at most `INT4_MAX`, without
 * its empty buckets at the end. Readers take a bucket past the end as 0, and most latencies leave the top half of the
 * 40 empty: that half is most of a rollup document's size.
 */
function histogram(h: readonly unknown[]): number[] {
  const out = h.map((x) => Math.min(Number(x), INT4_MAX));
  let end = out.length;
  while (end > 0 && out[end - 1] === 0) end--;
  return out.slice(0, end);
}

function rollupDoc(
  appId: string,
  metric: string,
  bucket: Date,
  dims: RollupDoc['dims'],
  figures: { count: number; sum: number; min: number | null; max: number | null; hist: number[] | null },
): RollupDoc {
  const key = dimsKey(dims);
  const doc: RollupDoc = {
    _id: rollupId(appId, metric, bucket, key),
    appId,
    metric,
    bucket,
    dims,
    dimsKey: key,
    count: Number(figures.count),
    sum: Number(figures.sum),
  };
  if (figures.min != null) doc.min = Number(figures.min);
  if (figures.max != null) doc.max = Number(figures.max);
  const hist = figures.hist ? histogram(figures.hist) : [];
  if (hist.length > 0) doc.hist = hist;
  return doc;
}

/** Element-wise sum, the longer array's length. */
function addHistograms(a: readonly number[], b: readonly unknown[]): number[] {
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) + Number(b[i] ?? 0));
}

/**
 * A source's groups as rollup documents. A document's events can come in several groups (one per latency bucket, one
 * per weight), added up here; weights as PostgreSQL adds a `real` column.
 */
function fold(rows: readonly SourceRow[]): RollupDoc[] {
  const groups = new Map<
    string,
    {
      r: SourceRow;
      count: number;
      weights: WeightRows[];
      sum: number;
      min: number | null;
      max: number | null;
      hist: number[] | null;
    }
  >();
  for (const r of rows) {
    const key = keyString({ appId: r._id.a, metric: r._id.m, dimsKey: dimsKey(r._id.d), bucket: r._id.t.getTime() });
    let g = groups.get(key);
    if (!g) {
      g = { r, count: 0, weights: [], sum: 0, min: null, max: null, hist: null };
      groups.set(key, g);
    }
    const { w, x } = r._id;
    if (w === undefined) g.count += Number(r.count);
    // PostgreSQL's `count * weight` is in float4: the count rounded to a float4, and the product of two float4s, exact
    // in double precision, rounded once.
    else g.weights.push({ w: x === undefined ? w : Math.fround(Math.fround(Number(x)) * w), n: Number(r.count) });
    g.sum += Number(r.sum);
    if (r.min != null) g.min = g.min === null ? Number(r.min) : Math.min(g.min, Number(r.min));
    if (r.max != null) g.max = g.max === null ? Number(r.max) : Math.max(g.max, Number(r.max));
    if (r._id.b != null) {
      g.hist ??= new Array<number>(BUCKETS).fill(0);
      g.hist[r._id.b] = (g.hist[r._id.b] ?? 0) + Number(r.hw ?? 0);
    }
    if (r.hist) g.hist = addHistograms(g.hist ?? [], r.hist);
  }
  return [...groups.values()].map((g) =>
    rollupDoc(g.r._id.a, g.r._id.m, g.r._id.t, g.r._id.d, { ...g, count: g.count + (realSum(g.weights) ?? 0) }),
  );
}

/**
 * Recomputes every metric's `grain` buckets in [from, to) for these apps from single events: documents that differ
 * from what is stored are replaced, and those no longer produced deleted. A metric whose figures overflow is skipped
 * and listed, as PostgreSQL skips a statement that fails on its data. Returns what the cascade carries up.
 */
async function rollupFromRaw(
  m: Mongo,
  grain: Grain,
  apps: string[],
  from: Date,
  to: Date,
  skipped: Skipped,
  recheck: Recheck = () => false,
): Promise<Touched> {
  const produced = new Map<string, RollupDoc>();
  const metrics: (string | RegExp)[] = [];
  for (const source of ROLLUP_SOURCES) {
    const rows = await source
      .from(m.c)
      .aggregate<SourceRow>([{ $match: source.match(apps, from, to) }, ...source.group(grain)])
      .toArray();
    const docs = fold(rows);
    if (!docs.every(finite)) {
      skipped.push(`${source.name} by ${grain} ${span(from.getTime(), to.getTime())}`);
      continue;
    }
    metrics.push(...source.metrics);
    for (const doc of docs) produced.set(keyString(keyOf(doc)), doc);
  }
  if (metrics.length === 0) return NOTHING;
  const into = grainCollection(m, grain);
  const stored = new Map<string, RollupDoc>();
  const window = { appId: { $in: apps }, metric: { $in: metrics }, bucket: { $gte: from, $lt: to } };
  for await (const doc of into.find(window)) stored.set(keyString(keyOf(doc)), doc);
  const written: Key[] = [];
  const unchanged: Key[] = [];
  const ops: AnyBulkWriteOperation<RollupDoc>[] = [];
  for (const [key, doc] of produced) {
    if (same(stored.get(key), doc)) {
      if (recheck(doc.bucket.getTime())) unchanged.push(keyOf(doc));
      continue;
    }
    written.push(keyOf(doc));
    ops.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
  }
  for (const [key, doc] of stored) {
    if (produced.has(key)) continue;
    written.push(keyOf(doc));
    ops.push({ deleteOne: { filter: { _id: doc._id } } });
  }
  if (ops.length > 0) await into.bulkWrite(ops, { ordered: false });
  return { written, recheck: unchanged };
}

/**
 * Recomputes the hours (from minutes) or days (from hours) holding the touched documents, for the touched groups
 * only: replaced from what the finer grain now holds when that differs from what is stored, or deleted when it holds
 * nothing. Buckets before `floor` are left alone (they are recomputed from single events). A group whose figures
 * overflow is skipped and listed, and the rest written. Returns what the next cascade carries up.
 */
async function cascade(
  m: Mongo,
  grain: 'hour' | 'day',
  finer: Touched,
  floor: number,
  skipped: Skipped,
): Promise<Touched> {
  const step = grain === 'hour' ? HOUR : DAY;
  const coarser = (keys: readonly Key[], into: Map<string, Key>) => {
    for (const k of keys) {
      const bucket = floorTo(k.bucket, step);
      if (bucket < floor) continue;
      const key = { ...k, bucket };
      into.set(keyString(key), key);
    }
    return into;
  };
  const recheck = coarser(finer.recheck, new Map());
  const touched = coarser(finer.written, new Map(recheck));
  if (touched.size === 0) return NOTHING;
  const keys = [...touched.values()];
  const from = Math.min(...keys.map((k) => k.bucket));
  const to = Math.max(...keys.map((k) => k.bucket)) + step;
  const source = grain === 'hour' ? m.c.rollup1m : m.c.rollup1h;
  const rows = await source
    .aggregate<{
      _id: { a: string; m: string; k: string; t: Date };
      dims: RollupDoc['dims'];
      count: number;
      sum: number;
      min: number | null;
      max: number | null;
      hist: number[] | null;
    }>([
      {
        $match: {
          appId: { $in: [...new Set(keys.map((k) => k.appId))] },
          metric: { $in: [...new Set(keys.map((k) => k.metric))] },
          dimsKey: { $in: [...new Set(keys.map((k) => k.dimsKey))] },
          bucket: { $gte: new Date(from), $lt: new Date(to) },
        },
      },
      {
        $group: {
          _id: { a: '$appId', m: '$metric', k: '$dimsKey', t: { $dateTrunc: { date: '$bucket', unit: grain } } },
          dims: { $first: '$dims' },
          count: { $sum: '$count' },
          sum: { $sum: '$sum' },
          min: { $min: '$min' },
          max: { $max: '$max' },
          hists: { $push: '$hist' },
        },
      },
      { $project: { dims: 1, count: 1, sum: 1, min: 1, max: 1, hist: sumHistograms('$hists') } },
    ])
    .toArray();
  const recomputed = new Map<string, RollupDoc>();
  for (const r of rows) {
    const key = keyString({ appId: r._id.a, metric: r._id.m, dimsKey: r._id.k, bucket: r._id.t.getTime() });
    if (touched.has(key)) recomputed.set(key, rollupDoc(r._id.a, r._id.m, r._id.t, r.dims, r));
  }
  const into = grainCollection(m, grain);
  const ids = keys.map((k) => rollupId(k.appId, k.metric, new Date(k.bucket), k.dimsKey));
  const stored = new Map<string, RollupDoc>();
  for await (const doc of into.find({ _id: { $in: ids } })) stored.set(keyString(keyOf(doc)), doc);
  const written: Key[] = [];
  const ops: AnyBulkWriteOperation<RollupDoc>[] = [];
  let overflowed = false;
  for (const [key, k] of touched) {
    const doc = recomputed.get(key);
    const was = stored.get(key);
    if (doc && !finite(doc)) {
      overflowed = true;
    } else if (doc && !same(was, doc)) {
      written.push(k);
      ops.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
    } else if (!doc && was) {
      written.push(k);
      ops.push({ deleteOne: { filter: { _id: was._id } } });
    }
  }
  if (overflowed) skipped.push(`${grain === 'hour' ? 'minutes into hours' : 'hours into days'} ${span(from, to)}`);
  if (ops.length > 0) await into.bulkWrite(ops, { ordered: false });
  return { written, recheck: [...recheck.values()] };
}

/** The apps by where a recompute from `from` may start for each: never before its single events are complete. */
function byStart(apps: readonly AppRetention[], from: number): Map<number, string[]> {
  const groups = new Map<number, string[]>();
  for (const app of apps) {
    const start = Math.max(from, app.rawFloor);
    groups.set(start, [...(groups.get(start) ?? []), app.appId]);
  }
  return groups;
}

async function appRetention(m: Mongo, now: Date): Promise<AppRetention[]> {
  const today = floorTo(now.getTime(), DAY);
  const apps = await m.c.apps.find({}, { projection: { rawRetentionDays: 1 } }).toArray();
  return apps.map((a) => ({ appId: a._id, rawFloor: today - (a.rawRetentionDays - 1) * DAY }));
}

/**
 * Recomputes rollups for [from, to): minutes for the last 14 days (and the hours and days holding them), and hours
 * and days from single events for older periods while those are kept. A period older than an app's raw retention is
 * left alone, so a recompute never shrinks a rollup.
 */
async function recompute(
  m: Mongo,
  from: number,
  to: number,
  now: Date,
  apps: readonly AppRetention[],
  skipped: Skipped,
  recheck: Recheck,
): Promise<void> {
  const minuteFloor = floorTo(now.getTime(), DAY) - MINUTE_RETENTION_DAYS * DAY;
  if (to > minuteFloor) {
    for (const [start, ids] of byStart(apps, Math.max(from, minuteFloor))) {
      for (let lo = start; lo < to; lo += CHUNK_MS.minute) {
        const hi = Math.min(to, lo + CHUNK_MS.minute);
        const minutes = await rollupFromRaw(m, 'minute', ids, new Date(lo), new Date(hi), skipped, recheck);
        const hours = await cascade(m, 'hour', minutes, minuteFloor, skipped);
        await cascade(m, 'day', hours, minuteFloor, skipped);
      }
    }
  }
  for (const grain of ['hour', 'day'] as const) {
    const step = grain === 'hour' ? HOUR : DAY;
    const start = floorTo(from, step);
    const end = Math.min(floorTo(to - 1, step) + step, minuteFloor);
    if (start >= minuteFloor) continue;
    for (const [lo0, ids] of byStart(apps, start)) {
      for (let lo = lo0; lo < end; lo += CHUNK_MS[grain]) {
        await rollupFromRaw(m, grain, ids, new Date(lo), new Date(Math.min(end, lo + CHUNK_MS[grain])), skipped);
      }
    }
  }
}

/**
 * `JobStorage.backfillRollups`: {@link recompute} for every app. Nothing marks what a backfill that stopped partway
 * left undone, so every group it covers is carried up.
 */
export async function backfillRollups(m: Mongo, from: Date, to: Date, now = new Date()): Promise<void> {
  await recompute(m, from.getTime(), to.getTime(), now, await appRetention(m, now), [], () => true);
}

/**
 * Whether a run has anything to do: a minute marked before `end`, or a single event that a source rolls up in
 * [from, end). One round trip however many sources, each stopping at its first match on an index, so a run while the
 * bot is quiet costs next to nothing.
 */
async function anythingToDo(m: Mongo, apps: string[], from: Date, end: Date): Promise<boolean> {
  const found = await m.c.dirtyBuckets
    .aggregate([
      { $match: { '_id.bucket': { $lt: end } } },
      { $limit: 1 },
      ...ROLLUP_SOURCES.map((source) => ({
        $unionWith: {
          coll: source.from(m.c).collectionName,
          pipeline: [{ $match: source.match(apps, from, end) }, { $limit: 1 }],
        },
      })),
      { $limit: 1 },
      { $project: { _id: 1 } },
    ])
    .toArray();
  return found.length > 0;
}

function mergeWindows(windows: [number, number][]): [number, number][] {
  const sorted = [...windows].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/**
 * The every-minute rollup run: recent minutes plus minutes marked dirty by late events (merged into ranges and capped
 * per run), then the hours and days they belong to, so hourly and daily charts are at most a minute behind.
 *
 * The recent window reaches back to before the previous run started (`since`), less the age at which ingest starts
 * marking events late, so an event that wasn't marked is always inside some run's window, even when runs fall behind.
 * Marks stay until the run that recomputed their minutes finishes, and the run marks its own recent minutes too: a run
 * that fails or dies leaves them for the next, which carries every group of those minutes up to its hour and day. A
 * mark raised again by a late event while the run works (`n`) stays.
 *
 * With nothing marked and no single event in the recent window, a run reads and writes nothing more: the minutes it
 * would recompute are as the previous runs left them. Only erasure deletes single events that recent, and counts
 * already rolled up may keep an erased user's events (ADR 0011).
 */
export async function runRollups(
  m: Mongo,
  now = new Date(),
  opts: { since?: Date | undefined } = {},
): Promise<{ windows: number; skipped: string[] }> {
  const { c } = m;
  const end = floorTo(now.getTime(), MINUTE) + MINUTE;
  const sinceFrom = opts.since ? floorTo(opts.since.getTime() - NOT_MARKED_MS, MINUTE) : end;
  const recentFrom = Math.max(end - MAX_RECENT_MS, Math.min(end - RECENT_MS, sinceFrom));
  const apps = await appRetention(m, now);
  const appIds = apps.map((a) => a.appId);
  if (!(await anythingToDo(m, appIds, new Date(recentFrom), new Date(end)))) return { windows: 0, skipped: [] };
  // The oldest marked minutes first, as many as one run takes, whichever apps marked them (a minute has a mark per
  // app and one of a run's). Those of the recent window are read before this run marks its own: a mark there now is a
  // late event's, or a run's that didn't finish. A backlog bigger than a run takes leaves them out of the first read.
  const limit = MAX_DIRTY_SPAN_MS / MINUTE;
  const cap = limit * (apps.length + 1);
  const marks = await c.dirtyBuckets
    .find({ '_id.bucket': { $lt: new Date(end) } })
    .sort({ '_id.bucket': 1 })
    .limit(cap)
    .toArray();
  const isRecent = (d: DirtyBucketDoc) => d._id.bucket.getTime() >= recentFrom;
  const recent =
    marks.length < cap
      ? marks.filter(isRecent)
      : await c.dirtyBuckets.find({ '_id.bucket': { $gte: new Date(recentFrom), $lt: new Date(end) } }).toArray();
  const older = marks.filter((d) => !isRecent(d));
  const buckets = [...new Set(older.map((d) => d._id.bucket.getTime()))].slice(0, limit);
  const taken = new Set(buckets);
  const claimed = older.filter((d) => taken.has(d._id.bucket.getTime()));
  const recheck = new Set([...buckets, ...recent.map((d) => d._id.bucket.getTime())]);

  const own: DirtyBucketDoc['_id'][] = [];
  for (let b = recentFrom; b < end; b += MINUTE) own.push({ appId: RUN_MARK, bucket: new Date(b) });
  await c.dirtyBuckets.bulkWrite(
    own.map((_id) => ({ updateOne: { filter: { _id }, update: { $setOnInsert: { n: 0 } }, upsert: true } })),
    { ordered: false },
  );

  // Newest first: what the dashboard shows now doesn't wait behind old history.
  const windows = mergeWindows([[recentFrom, end], ...buckets.map((b): [number, number] => [b, b + MINUTE])]).reverse();
  const skipped: Skipped = [];
  for (const [from, to] of windows) await recompute(m, from, to, now, apps, skipped, (b) => recheck.has(b));

  await c.dirtyBuckets.bulkWrite(
    [
      ...claimed.map((d) => ({ deleteOne: { filter: { _id: d._id, n: d.n } } })),
      ...own.map((_id) => ({ deleteOne: { filter: { _id } } })),
    ],
    { ordered: false },
  );
  return { windows: windows.length, skipped };
}
