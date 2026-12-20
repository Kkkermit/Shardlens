import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppStateCache } from '../src/ingest/app-state.js';
import type { AppRecord, Store } from '../src/storage/store.js';

const APP = '1234567890123456789';

/** A store that answers what ingest asks for every batch, counting how often it is asked. */
function store() {
  const reads = { app: 0, periods: 0, audit: 0 };
  const state = { periods: new Set(['2026-12']), auditDays: 30 as number | undefined };
  const fake = {
    apps: {
      get: async () => {
        reads.app++;
        return { mode: 'privacy', rawRetentionDays: 35 } as AppRecord;
      },
    },
    salts: {
      livePeriods: async () => {
        reads.periods++;
        return new Set(state.periods);
      },
    },
    settings: {
      get: async () => {
        reads.audit++;
        return state.auditDays;
      },
    },
  } as unknown as Store;
  return { fake, reads, state };
}

describe('AppStateCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads an app, its salt periods and its audit retention once per 30 seconds, not once per batch', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 20) });
    const { fake, reads } = store();
    const cache = new AppStateCache(fake);
    for (let i = 0; i < 12; i++) {
      await cache.app(APP);
      await cache.livePeriods(APP, ['2026-12']);
      await cache.auditRetentionDays(APP);
      vi.advanceTimersByTime(2_000);
    }
    expect(reads).toEqual({ app: 1, periods: 1, audit: 1 });
    vi.advanceTimersByTime(7_000);
    await cache.app(APP);
    await cache.livePeriods(APP, ['2026-12']);
    expect(reads).toMatchObject({ app: 2, periods: 2 });
  });

  it('reads the salts again at once for a period it does not know, as a new salt period begins', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 31, 23, 59, 50) });
    const { fake, reads, state } = store();
    const cache = new AppStateCache(fake);
    expect(await cache.livePeriods(APP, ['2026-12'])).toEqual(new Set(['2026-12']));
    // Another process makes January's salt and hands it to the SDKs.
    state.periods.add('2027-01');
    vi.advanceTimersByTime(1_000);
    expect(await cache.livePeriods(APP, ['2027-01'])).toEqual(new Set(['2026-12', '2027-01']));
    expect(reads.periods).toBe(2);
  });

  it('reads again for an unknown period at most every 5 seconds, so a batch with a made-up period costs little', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 20) });
    const { fake, reads } = store();
    const cache = new AppStateCache(fake);
    await cache.livePeriods(APP, ['2026-12']);
    for (let i = 0; i < 10; i++) {
      expect((await cache.livePeriods(APP, ['1999-01'])).has('1999-01')).toBe(false);
      vi.advanceTimersByTime(400);
    }
    expect(reads.periods).toBe(2);
    vi.advanceTimersByTime(1_200);
    await cache.livePeriods(APP, ['1999-01']);
    expect(reads.periods).toBe(3);
  });

  it('forgets an app whose settings this collector changed', async () => {
    const { fake, reads, state } = store();
    const cache = new AppStateCache(fake);
    expect(await cache.auditRetentionDays(APP)).toBe(30);
    state.auditDays = 7;
    expect(await cache.auditRetentionDays(APP)).toBe(30);
    cache.forget(APP);
    expect(await cache.auditRetentionDays(APP)).toBe(7);
    await cache.app(APP);
    expect(reads).toMatchObject({ app: 1, audit: 2 });
  });
});
