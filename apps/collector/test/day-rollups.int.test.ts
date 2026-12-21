import { uuidv7 } from '@shardlens/core';
import { Event } from '@shardlens/schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dimsKey } from '../src/storage/mongodb/collections.js';
import { APP_ID, bucketsOf, type Harness, onPostgres, startHarness } from './harness.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Each test works on a day of its own, in the past, so their runs never recompute each other's minutes. */
const TODAY = Math.floor(Date.now() / DAY) * DAY;

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.close();
});

const custom = (name: string, ts: number) => ({ id: uuidv7(ts), ts, type: 'custom', name, props: {} });

/** Stores events as ingest does when they arrive at `now`: those older than 2 minutes then are marked late. */
async function arrive(now: number, ...events: object[]) {
  const res = await h.store.ingest.write(
    {
      appId: APP_ID,
      env: 'production',
      release: undefined,
      instance: 'test:1',
      shards: [0],
      sdkVersion: '@shardlens/test@1.0.0',
      livePeriods: new Set(),
      now: new Date(now),
    },
    events.map((event, index) => ({ index, event: Event.parse(event) })),
  );
  expect(res.accepted).toBe(events.length);
}

const run = (now: number, opts: { since?: number; days: boolean }) =>
  h.store.jobs.runRollups(new Date(now), {
    since: opts.since === undefined ? undefined : new Date(opts.since),
    days: opts.days,
  });

interface Figures {
  count: number;
  sum: number;
  min: number | null;
  max: number | null;
  hist: number[] | null;
}

/** The app's hour or day rollups, by `metric bucket dimensions`. */
async function stored(grain: 'hour' | 'day'): Promise<Record<string, Figures>> {
  if (onPostgres) {
    const res = await h.db.query<Figures & { key: string }>(
      `SELECT concat_ws(' ', metric, bucket, dims::text) AS key, count, sum, min, max, hist
         FROM ${grain === 'hour' ? 'rollup_1h' : 'rollup_1d'} WHERE app_id = $1`,
      [APP_ID],
    );
    return Object.fromEntries(res.rows.map(({ key, ...figures }) => [key, figures]));
  }
  const docs = await h.mongo.c[grain === 'hour' ? 'rollup1h' : 'rollup1d'].find({ appId: APP_ID }).toArray();
  return Object.fromEntries(
    docs.map((d) => [
      `${d.metric} ${d.bucket.toISOString()} ${dimsKey(d.dims)}`,
      { count: d.count, sum: d.sum, min: d.min ?? null, max: d.max ?? null, hist: bucketsOf(d) ?? null },
    ]),
  );
}

/** The count a custom event's rollup holds for the hour or day starting at `bucket`. */
async function counted(grain: 'hour' | 'day', name: string, bucket: number): Promise<number> {
  if (onPostgres) {
    const res = await h.db.query<{ n: number }>(
      `SELECT coalesce(sum(count), 0)::float8 AS n FROM ${grain === 'hour' ? 'rollup_1h' : 'rollup_1d'}
        WHERE app_id = $1 AND metric = $2 AND bucket = $3`,
      [APP_ID, `custom.${name}`, new Date(bucket)],
    );
    return res.rows[0]?.n ?? 0;
  }
  const docs = await h.mongo.c[grain === 'hour' ? 'rollup1h' : 'rollup1d']
    .find({ appId: APP_ID, metric: `custom.${name}`, bucket: new Date(bucket) })
    .toArray();
  return docs.reduce((n, d) => n + d.count, 0);
}

describe('day rollups refreshed every 15 minutes', () => {
  it("leaves today's days as they are in a run without days, and the next run with days catches every group up", async () => {
    const day = TODAY - 2 * DAY;
    const hour = day + 10 * HOUR;
    const t = hour + 5 * MINUTE;
    await arrive(t, custom('in_both', t - 30_000));
    await run(t + MINUTE, { days: true });
    const days = await stored('day');
    expect(await counted('day', 'in_both', day)).toBe(1);

    // One more event for a group the day holds, and the first of a group it doesn't.
    await arrive(t + 2 * MINUTE, custom('in_both', t + 90_000), custom('skipped_only', t + 100_000));
    await run(t + 3 * MINUTE, { since: t + MINUTE, days: false });
    expect(await stored('day')).toEqual(days);
    expect(await counted('hour', 'in_both', hour)).toBe(2);
    expect(await counted('hour', 'skipped_only', hour)).toBe(1);

    // Nothing new arrives: what this run carries up to days is only what the run without days left behind.
    await run(t + 15 * MINUTE, { since: t + 3 * MINUTE, days: true });
    expect(await counted('day', 'in_both', day)).toBe(2);
    expect(await counted('day', 'skipped_only', day)).toBe(1);
    const caughtUp = await stored('day');
    await h.store.jobs.backfillRollups(new Date(day), new Date(t + 16 * MINUTE), new Date(t + 16 * MINUTE));
    expect(await stored('day')).toEqual(caughtUp);
  });

  it('still carries a late event into an older day up in a run without days', async () => {
    const older = TODAY - 4 * DAY;
    const now = older + DAY + 10 * HOUR;
    await arrive(now, custom('late_into_older', older + 10 * HOUR));
    await run(now, { days: false });
    expect(await counted('hour', 'late_into_older', older + 10 * HOUR)).toBe(1);
    expect(await counted('day', 'late_into_older', older)).toBe(1);
  });

  it('fixes yesterday on the first run after midnight when its last minutes were left behind', async () => {
    const midnight = TODAY - 5 * DAY;
    const yesterday = midnight - DAY;
    const evening = midnight - 10 * MINUTE;
    await arrive(evening, custom('before_midnight', evening - 30_000));
    await run(evening, { days: true });
    await arrive(midnight - 3 * MINUTE, custom('before_midnight', midnight - 3 * MINUTE - 30_000));
    await run(midnight - 2 * MINUTE, { since: evening, days: false });
    expect(await counted('day', 'before_midnight', yesterday)).toBe(1);

    await run(midnight + MINUTE, { since: midnight - 2 * MINUTE, days: true });
    expect(await counted('day', 'before_midnight', yesterday)).toBe(2);
  });

  it('catches up a day left behind when the next run with days comes days later, from a collector started afresh', async () => {
    const day = TODAY - 9 * DAY;
    const t = day + 12 * HOUR;
    await arrive(t, custom('before_a_stop', t - 30_000));
    await run(t, { days: true });
    await arrive(t + 2 * MINUTE, custom('before_a_stop', t + 90_000));
    // The collector stops after this run, and nothing runs for two days.
    await run(t + 3 * MINUTE, { since: t, days: false });
    expect(await counted('day', 'before_a_stop', day)).toBe(1);

    await run(day + 2 * DAY + 9 * HOUR, { days: true });
    expect(await counted('day', 'before_a_stop', day)).toBe(2);
  });
});
