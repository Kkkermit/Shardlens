import { BUCKETS } from '@shardlens/core';
import { type AnyBulkWriteOperation, Binary, type Collection, type Filter } from 'mongodb';
import { MAX_DIRTY_SPAN_MS, mergeWindows, minuteRollupFloor, recentWindow } from '../rollup-windows.js';
import { type DirtyBucketDoc, dimsKey, type RollupDoc, rollupId, sortedDims } from './collections.js';
import type { Mongo } from './connect.js';
import { realSum, type WeightRows } from './query/real-sums.js';
import { HIST_ARRAY, HIST_FROM_ZERO, HIST_SUMS } from './query/rollup-reads.js';
import { type Grain, ROLLUP_SOURCES, type SourceRow } from './rollup-sources.js';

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
 * carrying them up, since the next run finds those minutes as they should be. So a run marks the minutes it is about
 * to change, and they stay marked until it finishes (`DirtyBucketDoc`): the next run carries every group of a minute
 * that was marked when it started up to its hour and day, changed or not. A backfill, which nothing marks, carries up
 * every group it covers.
 *
 * Today's day documents would be rewritten nearly every minute and are read almost never, so the scheduler has most
 * runs leave them behind their hours (`days: false`). Such a run records the day (`shardlens_rollup_days_behind`)
 * before its marks go, and the next run that refreshes days recomputes every group of each recorded day from its
 * hours, then forgets it: what was left behind is caught up however many runs, processes or days later that is.
 */

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Most single-event history one recompute reads at once, by grain: a backfill goes through its range in pieces. */
const CHUNK_MS: Record<Grain, number> = { minute: 6 * HOUR, hour: 7 * DAY, day: 31 * DAY };
/** Histogram buckets are int4 on PostgreSQL, which keeps a full one at the maximum. */
const INT4_MAX = 2_147_483_647;
/** The `appId` of a minute a run is changing (`DirtyBucketDoc`). */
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
const keyOf = (d: Pick<RollupDoc, 'appId' | 'metric' | 'dims' | 'bucket'>): Key => ({
  appId: d.appId,
  metric: d.metric,
  dimsKey: dimsKey(d.dims),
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

/** What a recompute carries up to days of the hours it touched: all of them, unless the run leaves some days behind. */
type ToDays = (hours: Touched) => Promise<Touched>;
const ALL_DAYS: ToDays = async (hours) => hours;

/** Whether a minute's groups are carried up whether or not they changed, by its start in epoch ms. */
type Recheck = (minute: number) => boolean;

/** Called before documents are written or deleted, with the starts of their buckets in epoch ms. */
type BeforeWrite = (buckets: ReadonlySet<number>) => Promise<void>;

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
 * left out differing from one that is there, and numbers by value. A layout 1 rollup (`RollupDoc`) never matches what
 * this job writes, so a recompute that covers one writes it in this layout.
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
 * A histogram of every bucket from 0, as stored (`RollupDoc.h0` and `hist`): whole numbers (a sum may come back as a
 * 64-bit integer), each at most `INT4_MAX`, from the first bucket with a count to the last. Latencies of a few hundred
 * milliseconds leave about 15 buckets empty below them and 20 above, which are not stored.
 */
function storedHistogram(h: readonly unknown[]): Pick<RollupDoc, 'h0' | 'hist'> {
  const counts = h.map((x) => Math.min(Number(x), INT4_MAX));
  const first = counts.findIndex((x) => x !== 0);
  if (first === -1) return {};
  const hist = counts.slice(first, counts.findLastIndex((x) => x !== 0) + 1);
  return first === 0 ? { hist } : { h0: first, hist };
}

/** A rollup document as the job writes it, from its figures and its histogram of every bucket from 0. */
export function rollupDoc(
  appId: string,
  metric: string,
  bucket: Date,
  dims: RollupDoc['dims'],
  figures: { count: number; sum: number; min: number | null; max: number | null; hist: readonly unknown[] | null },
): RollupDoc {
  const doc: RollupDoc = {
    _id: rollupId(appId, metric, bucket, dimsKey(dims)),
    appId,
    metric,
    bucket,
    dims: sortedDims(dims),
    count: Number(figures.count),
    sum: Number(figures.sum),
  };
  if (figures.min != null) doc.min = Number(figures.min);
  if (figures.max != null) doc.max = Number(figures.max);
  if (figures.hist) Object.assign(doc, storedHistogram(figures.hist));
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
  beforeWrite?: BeforeWrite,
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
  if (ops.length > 0) {
    await beforeWrite?.(new Set(written.map((k) => k.bucket)));
    await into.bulkWrite(ops, { ordered: false });
  }
  return { written, recheck: unchanged };
}

/**
 * A rollup's dimensions with their fields in name order, as `dimsKey` orders them, so that a group's documents come
 * together whatever order their dimensions were written in.
 */
export const SORTED_DIMS = { $arrayToObject: { $sortArray: { input: { $objectToArray: '$dims' }, sortBy: { k: 1 } } } };

/**
 * Recomputes the `grain` documents of the groups `match` reads from the grain below (minutes into hours, hours into
 * days) and `wanted` keeps: replaced when that differs from what is stored (`stored` finds them), deleted when the
 * finer grain holds nothing. A group whose figures overflow is left as it is. Returns what it wrote or deleted, and
 * whether a group overflowed.
 */
async function regroup(
  m: Mongo,
  grain: 'hour' | 'day',
  match: Filter<RollupDoc>,
  wanted: (k: Key) => boolean,
  stored: Filter<RollupDoc>,
): Promise<{ written: Key[]; overflowed: boolean }> {
  const source = grain === 'hour' ? m.c.rollup1m : m.c.rollup1h;
  const rows = await source
    .aggregate<{
      _id: { a: string; m: string; d: RollupDoc['dims']; t: Date };
      count: number;
      sum: number;
      min: number | null;
      max: number | null;
      hist: number[];
    }>([
      { $match: match },
      HIST_FROM_ZERO,
      {
        $group: {
          _id: { a: '$appId', m: '$metric', d: SORTED_DIMS, t: { $dateTrunc: { date: '$bucket', unit: grain } } },
          count: { $sum: '$count' },
          sum: { $sum: '$sum' },
          min: { $min: '$min' },
          max: { $max: '$max' },
          ...HIST_SUMS,
        },
      },
      { $project: { count: 1, sum: 1, min: 1, max: 1, hist: [...HIST_ARRAY] } },
    ])
    .toArray();
  const recomputed = new Map<string, RollupDoc>();
  for (const r of rows) {
    const k = { appId: r._id.a, metric: r._id.m, dimsKey: dimsKey(r._id.d), bucket: r._id.t.getTime() };
    if (wanted(k)) recomputed.set(keyString(k), rollupDoc(r._id.a, r._id.m, r._id.t, r._id.d, r));
  }
  const into = grainCollection(m, grain);
  const was = new Map<string, RollupDoc>();
  for await (const doc of into.find(stored)) was.set(keyString(keyOf(doc)), doc);
  const written: Key[] = [];
  const ops: AnyBulkWriteOperation<RollupDoc>[] = [];
  let overflowed = false;
  for (const key of new Set([...recomputed.keys(), ...was.keys()])) {
    const doc = recomputed.get(key);
    const old = was.get(key);
    if (doc && !finite(doc)) {
      overflowed = true;
    } else if (doc && !same(old, doc)) {
      written.push(keyOf(doc));
      ops.push({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } });
    } else if (!doc && old) {
      written.push(keyOf(old));
      ops.push({ deleteOne: { filter: { _id: old._id } } });
    }
  }
  if (ops.length > 0) await into.bulkWrite(ops, { ordered: false });
  return { written, overflowed };
}

const carried = (grain: 'hour' | 'day') => (grain === 'hour' ? 'minutes into hours' : 'hours into days');

/**
 * Recomputes the hours (from minutes) or days (from hours) holding the touched documents, for the touched groups
 * only. Buckets before `floor` are left alone (they are recomputed from single events). A group whose figures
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
  const dimsKeys = [...new Set(keys.map((k) => k.dimsKey))];
  const { written, overflowed } = await regroup(
    m,
    grain,
    {
      appId: { $in: [...new Set(keys.map((k) => k.appId))] },
      metric: { $in: [...new Set(keys.map((k) => k.metric))] },
      bucket: { $gte: new Date(from), $lt: new Date(to) },
      // The touched groups' documents, by what each layout keeps: layout 1 `dimsKey`, layout 2 its dimensions in name
      // order (`RollupDoc.dims`), which parsing a `dimsKey` gives back.
      $or: [{ dims: { $in: dimsKeys.map((k) => JSON.parse(k) as RollupDoc['dims']) } }, { dimsKey: { $in: dimsKeys } }],
    },
    (k) => touched.has(keyString(k)),
    { _id: { $in: keys.map((k) => rollupId(k.appId, k.metric, new Date(k.bucket), k.dimsKey)) } },
  );
  if (overflowed) skipped.push(`${carried(grain)} ${span(from, to)}`);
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
  toDays: ToDays = ALL_DAYS,
  beforeMinutes?: BeforeWrite,
): Promise<void> {
  const minuteFloor = minuteRollupFloor(now);
  if (to > minuteFloor) {
    for (const [start, ids] of byStart(apps, Math.max(from, minuteFloor))) {
      for (let lo = start; lo < to; lo += CHUNK_MS.minute) {
        const hi = Math.min(to, lo + CHUNK_MS.minute);
        const minutes = await rollupFromRaw(
          m,
          'minute',
          ids,
          new Date(lo),
          new Date(hi),
          skipped,
          recheck,
          beforeMinutes,
        );
        const hours = await cascade(m, 'hour', minutes, minuteFloor, skipped);
        await cascade(m, 'day', await toDays(hours), minuteFloor, skipped);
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
 * Recomputes every group of these days (UTC midnights): from hours from the minute-rollup floor on, and from single
 * events before it while those are kept.
 */
async function refreshDays(
  m: Mongo,
  days: readonly number[],
  now: Date,
  apps: readonly AppRetention[],
  skipped: Skipped,
): Promise<void> {
  const minuteFloor = minuteRollupFloor(now);
  const recent = days.filter((d) => d >= minuteFloor);
  if (recent.length > 0) {
    const appIds = apps.map((a) => a.appId);
    const ranges = mergeWindows(recent.map((d): [number, number] => [d, d + DAY]));
    const { overflowed } = await regroup(
      m,
      'day',
      {
        appId: { $in: appIds },
        $or: ranges.map(([lo, hi]) => ({ bucket: { $gte: new Date(lo), $lt: new Date(hi) } })),
      },
      () => true,
      { appId: { $in: appIds }, bucket: { $in: recent.map((d) => new Date(d)) } },
    );
    if (overflowed) skipped.push(`${carried('day')} ${span(Math.min(...recent), Math.max(...recent) + DAY)}`);
  }
  for (const day of days) {
    if (day >= minuteFloor) continue;
    for (const [start, ids] of byStart(apps, day)) {
      if (start < day + DAY) await rollupFromRaw(m, 'day', ids, new Date(start), new Date(day + DAY), skipped);
    }
  }
}

/**
 * What a run has to do: `work` when a minute is marked before `end` or a source has a single event to roll up in
 * [from, end), and the days left behind their hours. One round trip however many sources, each stopping at its first
 * match on an index, so a run while the bot is quiet costs next to nothing.
 */
async function toDo(m: Mongo, apps: string[], from: Date, end: Date): Promise<{ work: boolean; behind: number[] }> {
  const found = await m.c.daysBehind
    .aggregate<{ _id: Date } | { work: true }>([
      {
        $unionWith: {
          coll: m.c.dirtyBuckets.collectionName,
          pipeline: [
            { $match: { '_id.bucket': { $lt: end } } },
            { $limit: 1 },
            ...ROLLUP_SOURCES.map((source) => ({
              $unionWith: {
                coll: source.from(m.c).collectionName,
                pipeline: [{ $match: source.match(apps, from, end) }, { $limit: 1 }],
              },
            })),
            { $limit: 1 },
            { $project: { _id: 0, work: { $literal: true } } },
          ],
        },
      },
    ])
    .toArray();
  const behind = found.flatMap((d) => ('_id' in d ? [d._id.getTime()] : []));
  return { work: behind.length < found.length, behind };
}

/**
 * Recomputes the recent minutes and the marked ones, and carries them up. Returns how many windows that took.
 *
 * Marks stay until the run that recomputed their minutes finishes, and the run marks each recent minute before it
 * changes it: a run that fails or dies leaves them for the next, which carries every group of those minutes up to its
 * hour and day. One that fails marks all of them, as it may not have got to writing any. A mark raised again while the
 * run works (`n`), by a late event or a run that overlaps it, stays.
 */
async function recomputeMinutes(
  m: Mongo,
  now: Date,
  apps: readonly AppRetention[],
  recentFrom: number,
  end: number,
  skipped: Skipped,
  toDays: ToDays,
): Promise<number> {
  const { c } = m;
  // The oldest marked minutes first, as many as one run takes, whichever apps marked them (a minute has a mark per
  // app and one of a run's). Those of the recent window are read before this run marks any: a mark there now is a late
  // event's, or a run's that didn't finish. A backlog bigger than a run takes leaves them out of the first read.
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

  /** The runs' marks this one takes away when it finishes, with the `n` it knows: those it found, and those it made. */
  const own = new Map(recent.filter((d) => d._id.appId === RUN_MARK).map((d) => [d._id.bucket.getTime(), d.n]));
  const runMark = (bucket: number): DirtyBucketDoc['_id'] => ({ appId: RUN_MARK, bucket: new Date(bucket) });
  // Older minutes are recomputed because they are marked, and stay so until the end of the run.
  const mark: BeforeWrite = async (minutes) => {
    const unmarked = [...minutes].filter((b) => b >= recentFrom && !own.has(b));
    if (unmarked.length === 0) return;
    const { upsertedIds } = await c.dirtyBuckets.bulkWrite(
      unmarked.map((b) => ({
        updateOne: { filter: { _id: runMark(b) }, update: { $inc: { n: 1 } }, upsert: true },
      })),
      { ordered: false },
    );
    // One that was there by now is another run's, whose minute this one didn't carry up whole.
    unmarked.forEach((b, i) => {
      if (i in upsertedIds) own.set(b, 1);
    });
  };

  // Newest first: what the dashboard shows now doesn't wait behind old history.
  const windows = mergeWindows([[recentFrom, end], ...buckets.map((b): [number, number] => [b, b + MINUTE])]).reverse();
  try {
    for (const [from, to] of windows)
      await recompute(m, from, to, now, apps, skipped, (b) => recheck.has(b), toDays, mark);
  } catch (error) {
    const minutes = new Set<number>();
    for (let b = recentFrom; b < end; b += MINUTE) minutes.add(b);
    await mark(minutes).catch(() => undefined);
    throw error;
  }

  const done = [
    ...claimed.map((d) => ({ deleteOne: { filter: { _id: d._id, n: d.n } } })),
    ...[...own].map(([b, n]) => ({ deleteOne: { filter: { _id: runMark(b), n } } })),
  ];
  if (done.length > 0) await c.dirtyBuckets.bulkWrite(done, { ordered: false });
  return windows.length;
}

/**
 * The every-minute rollup run: recent minutes plus minutes marked dirty by late events (merged into ranges and capped
 * per run), then the hours and days they belong to, so hourly charts are at most a minute behind. `since` is when the
 * previous run started ({@link recentWindow}).
 *
 * With `days: false` a run carries nothing up to today's day documents, and records the day when it leaves any of them
 * behind. A run with `days` (the default) recomputes every group of each recorded day once its own hours are written,
 * then forgets the day.
 *
 * With nothing marked, no single event in the recent window and no day to refresh, a run reads and writes nothing
 * more: the minutes it would recompute are as the previous runs left them. Only erasure deletes single events that
 * recent, and counts already rolled up may keep an erased user's events (ADR 0011).
 */
export async function runRollups(
  m: Mongo,
  now = new Date(),
  opts: { since?: Date | undefined; days?: boolean | undefined } = {},
): Promise<{ windows: number; skipped: string[] }> {
  const refresh = opts.days ?? true;
  const { from: recentFrom, end } = recentWindow(now, opts.since);
  const apps = await appRetention(m, now);
  const { work, behind } = await toDo(
    m,
    apps.map((a) => a.appId),
    new Date(recentFrom),
    new Date(end),
  );
  const skipped: Skipped = [];
  let windows = 0;
  if (work) {
    // Days whose hours this run carries up no further: today, when it leaves days for later, or those it refreshes
    // whole once its hours are written.
    const later = new Set(refresh ? behind : [floorTo(now.getTime(), DAY)]);
    const recorded = new Set(behind);
    const toDays: ToDays = async (hours) => {
      const carries = (k: Key) => !later.has(floorTo(k.bucket, DAY));
      for (const k of [...hours.written, ...hours.recheck]) {
        const day = floorTo(k.bucket, DAY);
        if (carries(k) || recorded.has(day)) continue;
        await m.c.daysBehind.updateOne({ _id: new Date(day) }, { $setOnInsert: {} }, { upsert: true });
        recorded.add(day);
      }
      return { written: hours.written.filter(carries), recheck: hours.recheck.filter(carries) };
    };
    windows = await recomputeMinutes(m, now, apps, recentFrom, end, skipped, toDays);
  }
  if (refresh && behind.length > 0) {
    await refreshDays(m, behind, now, apps, skipped);
    await m.c.daysBehind.deleteMany({ _id: { $in: behind.map((d) => new Date(d)) } });
  }
  return { windows, skipped };
}
