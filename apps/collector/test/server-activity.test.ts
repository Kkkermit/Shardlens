import { uuidv7 } from '@shardlens/core';
import { parseBatch } from '@shardlens/schema';
import { describe, expect, it } from 'vitest';
import type { Tx } from '../src/db.js';
import { ServerActivity } from '../src/ingest/server-activity.js';
import { writeEvents } from '../src/storage/postgres/ingest/write.js';

const APP_ID = '1234567890123456789';
const PERIOD = '2026-12';
const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 10);
const run = (guild: string, at: number) => ({ guild, ts: new Date(at) });

describe('ServerActivity', () => {
  it('writes a server once for each minute it ran commands in, not once per batch', () => {
    const activity = new ServerActivity();
    const first = activity.due(APP_ID, [run('1', NOW), run('2', NOW)]);
    expect(first).toHaveLength(2);
    activity.written(APP_ID, first);
    expect(activity.due(APP_ID, [run('1', NOW + 20_000), run('2', NOW + 40_000)])).toEqual([]);
    expect(activity.due(APP_ID, [run('1', NOW + MINUTE)]).map((r) => r.guild)).toEqual(['1']);
    expect(activity.due(APP_ID, [run('3', NOW)]).map((r) => r.guild)).toEqual(['3']);
  });

  it('keeps every run of a server it writes, so its first command time is the earliest of them', () => {
    const activity = new ServerActivity();
    activity.written(APP_ID, [run('1', NOW)]);
    const due = activity.due(APP_ID, [run('1', NOW - 5 * MINUTE), run('1', NOW + MINUTE)]);
    expect(due).toHaveLength(2);
  });

  it('writes a run older than any it wrote for a server, as a batch sent again late carries', () => {
    // The first command time decides whether a server counts as activated within a day of adding the bot.
    const activity = new ServerActivity();
    activity.written(APP_ID, [run('1', NOW), run('1', NOW + 2 * MINUTE)]);
    expect(activity.due(APP_ID, [run('1', NOW - 30 * MINUTE)])).toHaveLength(1);
    expect(activity.due(APP_ID, [run('1', NOW + MINUTE)])).toEqual([]);
    activity.written(APP_ID, [run('1', NOW - 30 * MINUTE)]);
    expect(activity.due(APP_ID, [run('1', NOW - 10 * MINUTE)])).toEqual([]);
  });

  it('writes again a server whose write never happened', () => {
    const activity = new ServerActivity();
    expect(activity.due(APP_ID, [run('1', NOW)])).toHaveLength(1);
    expect(activity.due(APP_ID, [run('1', NOW)])).toHaveLength(1);
  });

  it('keeps apps apart', () => {
    const activity = new ServerActivity();
    activity.written(APP_ID, [run('1', NOW)]);
    expect(activity.due('9876543210987654321', [run('1', NOW)])).toHaveLength(1);
  });
});

describe('server activity on PostgreSQL', () => {
  const batch = (at: number) => {
    const parsed = parseBatch({
      v: 1,
      mode: 'privacy',
      sdk: { name: '@shardlens/discordjs', version: '1.0.0' },
      app: { id: APP_ID, env: 'production' },
      source: { shards: [0], instance: 'test:1' },
      sentAt: new Date(at).toISOString(),
      events: [
        {
          id: uuidv7(at),
          ts: at,
          type: 'interaction',
          kind: 'chat_input',
          command: 'ticket',
          options: [],
          guild: '112233445566778899',
          locale: 'en-GB',
          user: `h1:${PERIOD}:${'a'.repeat(32)}`,
          premium: false,
          outcome: 'ok',
        },
      ],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    return parsed.events.map((event, index) => ({ index, event }));
  };
  const updates = async (activity: ServerActivity, at: number) => {
    let count = 0;
    const tx = {
      query: async (sql: string) => {
        if (sql.startsWith('UPDATE guilds g SET')) count++;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Tx;
    const ctx = {
      appId: APP_ID,
      env: 'production',
      release: undefined,
      instance: 'test:1',
      shards: [0],
      sdkVersion: '@shardlens/discordjs@1.0.0',
      livePeriods: new Set([PERIOD]),
      now: new Date(at),
    };
    await writeEvents(tx, ctx, batch(at), activity);
    return count;
  };

  it('updates a server once a minute while its commands keep coming', async () => {
    const activity = new ServerActivity();
    expect(await updates(activity, NOW)).toBe(1);
    expect(await updates(activity, NOW + 5_000)).toBe(0);
    expect(await updates(activity, NOW + 40_000)).toBe(0);
    expect(await updates(activity, NOW + MINUTE)).toBe(1);
  });
});
