import { randomUUID } from 'node:crypto';
import type { Binary, Document } from 'mongodb';
import type { Mongo } from './connect.js';
import { takeLease } from './leases.js';
import { SORTED_DIMS } from './rollups.js';

/** Rollups one update turns over: each update stays short, and holds the lease for a small part of its time. */
const BATCH = 1000;
const LEASE = 'rollup_layout';
/** Far longer than a batch takes, and renewed between them: it runs out only when its holder died. */
const LEASE_MS = 60_000;
const RENEW_MS = 20_000;

/** What only a layout 1 rollup has (`RollupDoc`). */
const LAYOUT_ONE = { dimsKey: { $exists: true } };

/**
 * A layout 1 rollup as layout 2, worked out by the server from the document as it is when written, so a recompute
 * landing between a read and a write can't be undone: `dimsKey` dropped, the dimensions put in name order, the
 * histogram cut to the buckets from the first with a count to the last (`h0` where it starts, when not at 0), as
 * `rollupDoc` in `rollups.ts` writes them. A histogram that has an `h0` already keeps its place.
 *
 * Its fields come out in `rollupDoc`'s order (a field that evaluates to nothing is left out): the rollup job compares
 * what it stores field by field, in order, and would otherwise write every upgraded document it recomputes once more.
 */
const UPGRADE: Document[] = [
  { $set: { _counted: { $map: { input: { $ifNull: ['$hist', []] }, in: { $ne: ['$$this', 0] } } } } },
  {
    $set: {
      _first: { $indexOfArray: ['$_counted', true] },
      _end: { $subtract: [{ $size: '$_counted' }, { $indexOfArray: [{ $reverseArray: '$_counted' }, true] }] },
    },
  },
  {
    $replaceWith: {
      _id: '$_id',
      appId: '$appId',
      metric: '$metric',
      bucket: '$bucket',
      dims: SORTED_DIMS,
      count: '$count',
      sum: '$sum',
      min: '$min',
      max: '$max',
      h0: {
        $let: {
          vars: { start: { $add: [{ $ifNull: ['$h0', 0] }, '$_first'] } },
          in: { $cond: [{ $and: [{ $gte: ['$_first', 0] }, { $gt: ['$$start', 0] }] }, '$$start', '$$REMOVE'] },
        },
      },
      hist: {
        $cond: [
          { $eq: ['$_first', -1] },
          '$$REMOVE',
          { $slice: ['$hist', '$_first', { $subtract: ['$_end', '$_first'] }] },
        ],
      },
    },
  },
];

/**
 * Rewrites every layout 1 rollup as layout 2, a batch at a time in `_id` order, holding a lease so that the processes
 * of a bot starting together don't all do it. Reads take both layouts meanwhile. `false` when another process holds
 * the lease or took it over: the upgrade isn't finished, and the next start or hourly job carries on with what is left.
 */
export async function upgradeRollups(m: Mongo): Promise<boolean> {
  const holder = randomUUID();
  if (!(await takeLease(m, LEASE, holder, LEASE_MS))) return false;
  let renewed = performance.now();
  try {
    for (const rollups of [m.c.rollup1m, m.c.rollup1h, m.c.rollup1d]) {
      let after: Binary | undefined;
      for (;;) {
        if (performance.now() - renewed > RENEW_MS) {
          if (!(await takeLease(m, LEASE, holder, LEASE_MS))) return false;
          renewed = performance.now();
        }
        const batch = await rollups
          .find({ ...LAYOUT_ONE, ...(after && { _id: { $gt: after } }) }, { projection: { _id: 1 } })
          .sort({ _id: 1 })
          .limit(BATCH)
          .batchSize(BATCH)
          .toArray();
        if (batch.length > 0) {
          await rollups.updateMany({ _id: { $in: batch.map((d) => d._id) }, ...LAYOUT_ONE }, UPGRADE);
        }
        if (batch.length < BATCH) break;
        after = batch.at(-1)?._id;
      }
    }
    return true;
  } finally {
    await m.c.leases.deleteOne({ _id: LEASE, holder }).catch(() => undefined);
  }
}
