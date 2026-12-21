import { BUCKETS } from '@shardlens/core';
import type { Document } from 'mongodb';
import { encodeValue } from '../../../query/dimensions.js';
import type { Filter } from '../../../query/spec.js';
import { POSTGRES_BUCKET_UPPER_MS } from '../histogram.js';

/**
 * `dims->>field`: a dimension as text, `null` when the rollup has none. Codes, `true` and `false` print as `jsonb`
 * prints them. `field` is one of the spec's dimensions, never free text.
 */
export const dim = (field: string): Document => ({ $toString: `$dims.${field}` });

/** `coalesce(dims->>field, '')`, the key rollups are grouped under. */
export const dimKey = (field: string): Document => ({ $ifNull: [dim(field), ''] });

/** PostgreSQL's `filterSql`: every filter's dimension equal to one of its values, as stored codes. */
export function dimFilters(filters: readonly Filter[]): Document {
  if (filters.length === 0) return {};
  return {
    $expr: {
      $and: filters.map((f) => ({
        $in: [
          dim(f.field),
          { $literal: (Array.isArray(f.value) ? f.value : [f.value]).map((v) => encodeValue(f.field, v)) },
        ],
      })),
    },
  };
}

const HIST_FIELDS = Array.from({ length: BUCKETS }, (_, i) => `b${i}`);

/**
 * The stage before {@link HIST_SUMS}: each rollup's histogram from bucket 0, where `RollupDoc.hist` is stored from
 * bucket `h0` (0 when it has none, as in layout 1). Once per document, it costs less than working out the offset in
 * each of the 40 sums.
 */
export const HIST_FROM_ZERO: Document = {
  $set: {
    hist: {
      $concatArrays: [
        { $slice: [{ $literal: new Array<number>(BUCKETS).fill(0) }, { $ifNull: ['$h0', 0] }] },
        { $ifNull: ['$hist', []] },
      ],
    },
  },
};

/**
 * `$group` accumulators for `shardlens_hist_sum(hist)` of rollups, after {@link HIST_FROM_ZERO}: one sum per latency
 * bucket (`b0` to `b39`). Unlike collecting the histograms, they hold nothing per document. A group without histograms
 * sums to zeros, which the quantile reads as PostgreSQL reads a `NULL` histogram.
 */
export const HIST_SUMS: Document = Object.fromEntries(
  HIST_FIELDS.map((f, i) => [f, { $sum: { $arrayElemAt: ['$hist', i] } }]),
);

/** As {@link HIST_SUMS}, adding up groups that have them. */
export const HIST_RESUMS: Document = Object.fromEntries(HIST_FIELDS.map((f) => [f, { $sum: `$${f}` }]));

/** The histogram of a group with {@link HIST_SUMS}, as one array. */
export const HIST_ARRAY: readonly string[] = HIST_FIELDS.map((f) => `$${f}`);

/**
 * `shardlens_hist_quantile(hist, q)` in a pipeline: the upper bound of the first bucket where the cumulative share
 * reaches `q`, `null` for an empty histogram. The bounds are PostgreSQL's own (`histogram.ts`), so values are equal.
 */
export function histQuantile(hist: unknown, q: number): Document {
  const step = {
    $cond: [
      { $ne: ['$$value.i', null] },
      '$$value',
      {
        $let: {
          vars: { c: { $add: ['$$value.c', { $ifNull: [{ $arrayElemAt: ['$$h', '$$this'] }, 0] }] } },
          in: {
            c: '$$c',
            i: {
              $cond: [{ $and: [{ $gt: ['$$c', 0] }, { $gte: [{ $divide: ['$$c', '$$total'] }, q] }] }, '$$this', null],
            },
          },
        },
      },
    ],
  };
  return {
    $let: {
      vars: { h: hist },
      in: {
        $let: {
          vars: { total: { $sum: '$$h' } },
          in: {
            $cond: [
              { $gt: ['$$total', 0] },
              {
                $let: {
                  vars: {
                    found: { $reduce: { input: { $range: [0, BUCKETS] }, initialValue: { c: 0, i: null }, in: step } },
                  },
                  in: {
                    $cond: [
                      { $eq: ['$$found.i', null] },
                      null,
                      { $arrayElemAt: [{ $literal: POSTGRES_BUCKET_UPPER_MS }, '$$found.i'] },
                    ],
                  },
                },
              },
              null,
            ],
          },
        },
      },
    },
  };
}

const QUANTILE = { p50: 0.5, p95: 0.95, p99: 0.99 } as const;

/**
 * A `stat` of a group with `count`, `sum` and {@link HIST_SUMS}, as PostgreSQL's `STAT_SQL` computes it:
 * `sum(count)`, `sum(sum)`, `sum(sum) / nullif(sum(count), 0)` or a histogram quantile.
 */
export function statValue(stat: 'count' | 'sum' | 'avg' | 'p50' | 'p95' | 'p99'): Document | string {
  switch (stat) {
    case 'count':
      return '$count';
    case 'sum':
      return '$sum';
    case 'avg':
      return { $cond: [{ $eq: ['$count', 0] }, null, { $divide: ['$sum', '$count'] }] };
    default:
      return histQuantile([...HIST_ARRAY], QUANTILE[stat]);
  }
}

/** Whether a stat reads the histograms, so groups that don't need them skip their 40 sums. */
export const readsHistogram = (stat: string): boolean => stat in QUANTILE;
