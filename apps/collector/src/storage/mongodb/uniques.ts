import type { AnyBulkWriteOperation, Binary, Document } from 'mongodb';
import { periodBounds } from '../periods.js';
import type { UniqueCountDoc, UniqueDoc } from './collections.js';
import type { Mongo } from './connect.js';
import { isDuplicateKey } from './duplicate-key.js';
import { idPrefix } from './query/id-prefix.js';

const DAY = 86_400_000;

/** A unique-user document's `_id`, its fields always in this order: `_id` equality and ranges compare in order. */
export function uniqueId(
  appId: string,
  period: string,
  scope: string,
  scopeKey: string,
  day: string,
  userHash: Binary,
): UniqueDoc['_id'] {
  return { appId, period, scope, scopeKey, day, userHash };
}

/**
 * An app's unique-user documents of one salt period, as a range of `_id` ({@link uniqueId} order), so the `_id` index
 * finds them without an index of their own on a collection this large.
 */
export function uniquesOfPeriod(appId: string, period: string): Document {
  return idPrefix({ appId, period }, 'scope');
}

const countId = (
  appId: string,
  grain: UniqueCountDoc['_id']['grain'],
  startDay: string,
  scope: string,
  scopeKey: string,
): UniqueCountDoc['_id'] => ({ appId, grain, startDay, scope, scopeKey });

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** A count as computed. Only day counts carry new users. */
interface Count {
  id: UniqueCountDoc['_id'];
  users: number;
  newUsers?: number;
}

/**
 * Writes a count unless it is final: the filter then matches nothing, and the insert the upsert falls back to is
 * refused as a duplicate.
 */
function countWrite({ id, users, newUsers }: Count, final: boolean): AnyBulkWriteOperation<UniqueCountDoc> {
  return {
    updateOne: {
      filter: { _id: id, final: { $ne: true } },
      update:
        newUsers === undefined
          ? { $set: { users, final }, $setOnInsert: { newUsers: 0 } }
          : { $set: { users, newUsers, final } },
      upsert: true,
    },
  };
}

const countKey = (id: UniqueCountDoc['_id']) => `${id.grain}\0${id.startDay}\0${id.scope}\0${id.scopeKey}`;

/** IDs per read. A count per server and period: those of the largest bots don't fit MongoDB's 16 MB for one command. */
const READ_IDS = 10_000;

/** The counts of an app that differ from what is stored: most are of days gone by, and never change again. */
async function changedCounts(m: Mongo, counts: readonly Count[], final: boolean): Promise<Count[]> {
  const stored = new Map<string, UniqueCountDoc>();
  for (let i = 0; i < counts.length; i += READ_IDS) {
    const ids = counts.slice(i, i + READ_IDS).map((c) => c.id);
    for await (const doc of m.c.uniqueCounts.find({ _id: { $in: ids } })) stored.set(countKey(doc._id), doc);
  }
  return counts.filter(({ id, users, newUsers = 0 }) => {
    const was = stored.get(countKey(id));
    return !was || (!was.final && (was.users !== users || was.newUsers !== newUsers || was.final !== final));
  });
}

/** The scopes counted for the whole period: older versions also wrote `locale` and `install`, which nothing reads. */
const COUNTED_SCOPES = ['global', 'command', 'guild'];

/**
 * Unique-user counts for every salt whose secret is still there (or one app, or one period): per day with new users
 * (first day seen in the period), per ISO week wholly inside the period, and for the whole period.
 *
 * A week that spans two periods gets no count: the same person has a different hash in each, so the users of the two
 * parts can't be told apart.
 */
export async function runUniques(m: Mongo, appId?: string, onlyPeriod?: string, final = false): Promise<void> {
  const { c } = m;
  const salts = await c.salts
    .find(
      {
        secret: { $exists: true },
        ...(appId === undefined ? {} : { '_id.appId': appId }),
        ...(onlyPeriod === undefined ? {} : { '_id.period': onlyPeriod }),
      },
      { projection: { _id: 1 } },
    )
    .toArray();
  for (const { _id: salt } of salts) {
    const bounds = periodBounds(salt.period);
    if (!bounds) continue;
    const of = uniquesOfPeriod(salt.appId, salt.period);
    const [days, weeks, whole] = await Promise.all([
      c.uniques
        .aggregate<{ _id: { s: string; k: string; d: string }; users: number; newUsers: number }>([
          { $match: { ...of, '_id.scope': { $in: ['global', 'command'] } } },
          {
            $group: {
              _id: { s: '$_id.scope', k: '$_id.scopeKey', h: '$_id.userHash' },
              first: { $min: '$_id.day' },
              days: { $push: '$_id.day' },
            },
          },
          { $unwind: '$days' },
          {
            $group: {
              _id: { s: '$_id.s', k: '$_id.k', d: '$days' },
              users: { $sum: 1 },
              newUsers: { $sum: { $cond: [{ $eq: ['$days', '$first'] }, 1, 0] } },
            },
          },
        ])
        .toArray(),
      c.uniques
        .aggregate<{ _id: { k: string; w: Date }; users: number }>([
          { $match: { ...of, '_id.scope': 'global' } },
          {
            $project: {
              k: '$_id.scopeKey',
              h: '$_id.userHash',
              w: {
                $dateTrunc: {
                  date: { $dateFromString: { dateString: '$_id.day', format: '%Y-%m-%d' } },
                  unit: 'week',
                  startOfWeek: 'monday',
                },
              },
            },
          },
          { $match: { w: { $gte: new Date(bounds.start), $lte: new Date(bounds.end - 7 * DAY) } } },
          { $group: { _id: { k: '$k', w: '$w', h: '$h' } } },
          { $group: { _id: { k: '$_id.k', w: '$_id.w' }, users: { $sum: 1 } } },
        ])
        .toArray(),
      c.uniques
        .aggregate<{ _id: { s: string; k: string }; users: number }>([
          { $match: { ...of, '_id.scope': { $in: COUNTED_SCOPES } } },
          { $group: { _id: { s: '$_id.scope', k: '$_id.scopeKey', h: '$_id.userHash' } } },
          { $group: { _id: { s: '$_id.s', k: '$_id.k' }, users: { $sum: 1 } } },
        ])
        .toArray(),
    ]);
    const start = isoDay(bounds.start);
    const counts: Count[] = [
      ...days.map(({ _id: { s, k, d }, users, newUsers }) => ({
        id: countId(salt.appId, 'day', d, s, k),
        users,
        newUsers,
      })),
      ...weeks.map((r) => ({
        id: countId(salt.appId, 'week', isoDay(r._id.w.getTime()), 'global', r._id.k),
        users: r.users,
      })),
      ...whole.map((r) => ({ id: countId(salt.appId, 'month', start, r._id.s, r._id.k), users: r.users })),
    ];
    const changed = await changedCounts(m, counts, final);
    if (changed.length === 0) continue;
    try {
      await c.uniqueCounts.bulkWrite(
        changed.map((count) => countWrite(count, final)),
        { ordered: false },
      );
    } catch (error) {
      // Final counts refusing their rewrite.
      if (!isDuplicateKey(error)) throw error;
    }
  }
}
