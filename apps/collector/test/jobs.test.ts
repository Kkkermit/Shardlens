import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db.js';
import { startJobs } from '../src/jobs/scheduler.js';
import { PostgresStore } from '../src/storage/postgres/store.js';
import { fakeClient } from './fake-pool.js';

const silent = { info: () => undefined, error: () => undefined };

afterEach(() => {
  vi.useRealTimers();
});

describe('job scheduler', () => {
  it('skips a tick while the same job is still running, instead of queueing it again', async () => {
    vi.useFakeTimers();
    let claims = 0;
    let release: () => void = () => undefined;
    const stuck = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ ok: true }] };
      if (sql.includes('DELETE FROM dirty_buckets')) {
        // The first rollup run takes minutes; later ones are quick.
        if (++claims === 1) await stuck;
      }
      return { rows: [], rowCount: 0 };
    };
    const client = Object.assign(new EventEmitter(), { query, release: () => undefined });
    const db = { query, connect: async () => client } as unknown as Db;
    const jobs = startJobs(new PostgresStore(db), silent);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(claims).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // Five ticks passed while it ran; none of them left a run waiting behind it.
    expect(claims).toBe(1);
    await jobs.stop();
  });

  it('runs a job as often as it is due when the election finished between two ticks', async () => {
    vi.useFakeTimers();
    let uniques = 0;
    const query = async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ ok: true }] };
      if (sql.includes('FROM salts') && sql.includes('$2::text IS NULL')) uniques++;
      return { rows: [], rowCount: 0 };
    };
    const client = Object.assign(new EventEmitter(), { query, release: () => undefined });
    // The lock connection takes 20 seconds, so the election's run is 20 seconds behind the minute ticks.
    const connect = () => new Promise((resolve) => setTimeout(() => resolve(client), 20_000));
    const jobs = startJobs(new PostgresStore({ query, connect } as unknown as Db), silent);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(uniques).toBe(1);
    // Due every 15 minutes: run at the fifteenth minute's tick, not left for the sixteenth.
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(uniques).toBe(2);
    await jobs.stop();
  });

  it('runs a five-minute job every five minutes, however long the jobs take', async () => {
    vi.useFakeTimers();
    const statements: string[] = [];
    const errors: object[] = [];
    const db = {
      async query(sql: string) {
        statements.push(sql);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { rows: [], rowCount: 0 };
      },
      connect: async () => ({
        on: () => undefined,
        release: () => undefined,
        query: async () => ({ rows: [{ ok: true }] }),
      }),
    } as unknown as Db;
    const jobs = startJobs(
      new PostgresStore(db),
      { info: () => undefined, error: (entry) => void errors.push(entry) },
      { settingsKey: Buffer.alloc(32, 1).toString('base64'), dashboardUrl: new URL('https://stats.example.com') },
    );

    await vi.advanceTimersByTimeAsync(10.5 * 60_000);
    // At 0, 5 and 10 minutes. Timed from when a run finished, the second would wait for the sixth minute.
    expect(statements.filter((sql) => sql.includes('FROM reports r'))).toHaveLength(3);
    expect(errors).toEqual([]);

    const stopped = jobs.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await stopped;
  });

  it('keeps one connection, with one error listener, while another collector leads', async () => {
    vi.useFakeTimers();
    const clients: ReturnType<typeof fakeClient>[] = [];
    const db = {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => {
        const c = fakeClient([{ ok: false }]);
        clients.push(c);
        return c.client;
      },
    } as unknown as Db;
    const jobs = startJobs(new PostgresStore(db), silent);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.client.listenerCount('error')).toBe(1);

    // A broken connection goes back to the pool to be destroyed, and the next attempt opens a new one.
    clients[0]?.client.emit('error', new Error('Connection terminated unexpectedly'));
    expect(clients[0]?.released).toEqual([true]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(clients).toHaveLength(2);
    await jobs.stop();
    expect(clients[1]?.released).toEqual([false]);
  });
});
