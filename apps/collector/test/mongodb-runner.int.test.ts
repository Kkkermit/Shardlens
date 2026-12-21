import { ShardlensClient, uuidv7, type WireEvent } from '@shardlens/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MongoCollector, startMongoCollector } from '../src/mongodb.js';
import type { MongoStore } from '../src/storage/mongodb/store.js';
import { mongoStore } from './harness.js';

const APP_ID = '1234567890123456789';

/** The collector inside the bot, as `createShardlens(client, { mongodb })` starts it: no port, keys or server. */
describe('the MongoDB runner', () => {
  let backing: Awaited<ReturnType<typeof mongoStore>>;
  const started: MongoCollector[] = [];
  const start = async (options: Partial<Parameters<typeof startMongoCollector>[0]> = {}) => {
    const collector = await startMongoCollector({
      uri: backing.databaseUrl,
      appId: APP_ID,
      logLevel: 'silent',
      ...options,
    });
    started.push(collector);
    return collector;
  };

  beforeAll(async () => {
    backing = await mongoStore();
  });
  afterAll(async () => {
    for (const collector of started) await collector.close();
    await backing?.close();
  });

  it('stores what the SDK sends through its in-process fetch', async () => {
    const collector = await start();
    expect(collector.dashboardUrl).toBeUndefined();
    const client = new ShardlensClient({
      // As the SDK's mongodb option does: the URL and key only pass core's checks.
      endpoint: 'http://localhost',
      apiKey: 'slk_ingest_in_process',
      fetch: collector.fetch,
      sdk: { name: '@shardlens/e2e', version: '0.0.0' },
      flushIntervalMs: 60_000,
      source: () => ({ shards: [0], instance: 'mongo:1' }),
      logger: { warn: () => undefined },
    });
    for (let i = 0; i < 50 && !client.ready; i++) await new Promise((r) => setTimeout(r, 20));
    expect(client.ready).toBe(true);
    for (let i = 0; i < 12; i++) {
      client.enqueueWithUser(
        String(600000000000000000n + BigInt(i % 3)),
        Date.now(),
        3,
        (user) =>
          ({
            id: uuidv7(),
            ts: Date.now(),
            type: 'interaction',
            kind: 'chat_input',
            command: 'runner',
            options: [],
            locale: 'en-GB',
            user,
            premium: false,
            outcome: 'ok',
            ackMs: 80,
          }) as WireEvent,
      );
    }
    await new Promise((r) => setTimeout(r, 50));
    await client.flush();
    await client.shutdown({ timeoutMs: 2_000 });
    expect(client.stats()).toMatchObject({ queueDepth: 0, failedFlushes: 0 });

    const { c } = (backing.store as MongoStore).mongo;
    const stored = await c.interactions.find({ appId: APP_ID, command: 'runner' }).toArray();
    expect(stored).toHaveLength(12);
    expect(new Set(stored.map((d) => Buffer.from(d.userHash.buffer).toString('hex'))).size).toBe(3);
    expect(JSON.stringify(stored)).not.toContain('60000000000000000');
  });

  it('gives every process of a bot the same keys, and the same secrets', async () => {
    const [a, b] = await Promise.all([start(), start()]);
    expect(a.readKey).toMatch(/^slk_read_[\w-]{43}$/);
    expect(b.readKey).toBe(a.readKey);
    expect(b.activityKey).toBe(a.activityKey);
    const { c } = (backing.store as MongoStore).mongo;
    expect(await c.secrets.countDocuments({ _id: `app:${APP_ID}` })).toBe(1);
  });

  it('starts every process of a sharded bot at once on a new database, and stores each key once', async () => {
    // Keys are told apart by a unique index on their hash: stored before it exists, two processes stored the same key
    // twice, and the index (so every later start) failed on the copies for good.
    const database = 'burst_start';
    const all = await Promise.all(Array.from({ length: 6 }, () => start({ database })));
    expect(new Set(all.map((c) => c.readKey)).size).toBe(1);
    const { client } = (backing.store as MongoStore).mongo;
    const keys = client.db(database).collection('shardlens_api_keys');
    const copies = await keys.aggregate([{ $group: { _id: '$sha256', n: { $sum: 1 } } }]).toArray();
    expect(copies.map((k) => k.n)).toEqual([1, 1, 1]);
    expect(await keys.countDocuments({ revokedAt: { $exists: true } })).toBe(0);
    expect((await keys.indexes()).find((i) => i.unique)?.key).toEqual({ sha256: 1 });
    await start({ database });
  });

  it('starts on a database where processes that started together stored a key twice', async () => {
    const database = 'key_copies';
    await (await start({ database })).close();
    const { client } = (backing.store as MongoStore).mongo;
    const db = client.db(database);
    const keys = db.collection<{ _id: string; scope: string; revokedAt?: Date }>('shardlens_api_keys');
    // As collector 1.3.0 could leave it: no unique index, a revoked and an active copy of one key, two active of another.
    await keys.dropIndex('sha256_1');
    await db.collection<{ _id: string }>('shardlens_counters').deleteOne({ _id: 'index_layout' });
    const [ingest, read] = await Promise.all(['ingest', 'read'].map((scope) => keys.findOne({ scope })));
    await keys.insertMany([
      { ...ingest!, _id: '0', revokedAt: new Date() },
      { ...read!, _id: '7' },
    ]);

    const collector = await start({ database });
    expect((await keys.find().toArray()).map((k) => [k._id, k.revokedAt])).toEqual([
      ['1', undefined],
      ['2', undefined],
      ['3', undefined],
    ]);
    expect((await keys.indexes()).find((i) => i.unique)?.key).toEqual({ sha256: 1 });
    expect((await collector.fetch('http://localhost/v1/config')).status).toBe(200);
  });

  it('serves the dashboard from the first process that asks for the port, and signs in once by link', async () => {
    const port = 18_000 + Math.floor(Math.random() * 1_000);
    const first = await start({ dashboard: { port } });
    const second = await start({ dashboard: { port } });
    expect(first.dashboardUrl).toBe(`http://localhost:${port}`);
    expect(second.dashboardUrl).toBeUndefined();
    expect(second.signInLink()).toBeUndefined();

    const link = first.signInLink();
    expect(link).toMatch(new RegExp(`^http://localhost:${port}/auth/link/[\\w-]{43}$`));
    const signIn = await fetch(link ?? '', { redirect: 'manual' });
    expect(signIn.status).toBe(302);
    const cookie = signIn.headers.get('set-cookie')?.split(';')[0] ?? '';
    const me = (await (await fetch(`http://localhost:${port}/auth/me`, { headers: { cookie } })).json()) as {
      method: string;
    };
    expect(me.method).toBe('link');
    const readyz = await fetch(`http://localhost:${port}/readyz`);
    expect(readyz.status).toBe(200);
  });

  it('stores what its own SDK sends while it serves the dashboard', async () => {
    const port = 20_000 + Math.floor(Math.random() * 1_000);
    const collector = await start({ dashboard: { port } });
    expect(collector.dashboardUrl).toBe(`http://localhost:${port}`);
    const client = new ShardlensClient({
      endpoint: 'http://localhost',
      apiKey: 'slk_ingest_in_process',
      fetch: collector.fetch,
      sdk: { name: '@shardlens/e2e', version: '0.0.0' },
      flushIntervalMs: 60_000,
      source: () => ({ shards: [0], instance: 'mongo:dashboard' }),
      logger: { warn: () => undefined },
    });
    for (let i = 0; i < 50 && !client.ready; i++) await new Promise((r) => setTimeout(r, 20));
    expect(client.ready).toBe(true);
    client.enqueueWithUser('600000000000000009', Date.now(), 3, (user) => ({
      id: uuidv7(),
      ts: Date.now(),
      type: 'interaction',
      kind: 'chat_input',
      command: 'served',
      options: [],
      locale: 'en-GB',
      user,
      premium: false,
      outcome: 'ok',
      ackMs: 80,
    }));
    await new Promise((r) => setTimeout(r, 50));
    await client.flush();
    await client.shutdown({ timeoutMs: 2_000 });
    expect(client.stats()).toMatchObject({ queueDepth: 0, failedFlushes: 0 });
    const { c } = (backing.store as MongoStore).mongo;
    expect(await c.interactions.countDocuments({ appId: APP_ID, command: 'served' })).toBe(1);

    // The same process answers the dashboard and the API `@shardlens/client` reads, on its port.
    expect((await fetch(`http://localhost:${port}/`)).status).toBe(200);
    const meta = await fetch(`http://localhost:${port}/v1/meta`, {
      headers: { authorization: `Bearer ${collector.readKey}` },
    });
    expect(meta.status).toBe(200);
    // Its own fetch reaches the whole API, as before: it goes through the server.
    expect((await collector.fetch('http://localhost/readyz')).status).toBe(200);
  });

  it('finds the app by itself when only one has used the database', async () => {
    const collector = await start({ appId: undefined });
    expect(collector.appId).toBe(APP_ID);
  });

  it('keeps its collections in the database it is told to, for a user allowed into one only', async () => {
    const collector = await start({ appId: '1234567890123456780', database: 'bot_only' });
    const { client } = (backing.store as MongoStore).mongo;
    const there = await client.db('bot_only').collection('shardlens_secrets').countDocuments();
    expect(there).toBe(1);
    expect(collector.appId).toBe('1234567890123456780');
  });

  it('starts with SHARDLENS_SETTINGS_KEY listed in the environment with no value, as a .env often has it', async () => {
    const before = process.env.SHARDLENS_SETTINGS_KEY;
    process.env.SHARDLENS_SETTINGS_KEY = '';
    try {
      const collector = await start();
      expect(collector.appId).toBe(APP_ID);
    } finally {
      if (before === undefined) delete process.env.SHARDLENS_SETTINGS_KEY;
      else process.env.SHARDLENS_SETTINGS_KEY = before;
    }
  });

  it('keeps single events the number of days it is given, instead of Settings', async () => {
    const appId = '1234567890123456781';
    const { c } = (backing.store as MongoStore).mongo;
    const days = async () => (await c.apps.findOne({ _id: appId }))?.rawRetentionDays;
    await start({ appId });
    expect(await days()).toBe(35);
    const port = 19_000 + Math.floor(Math.random() * 1_000);
    const collector = await start({ appId, rawRetentionDays: 14, dashboard: { port } });
    expect(await days()).toBe(14);
    expect(await c.adminAudit.find({ appId, action: 'settings_update' }).toArray()).toEqual([
      expect.objectContaining({ details: { fields: ['rawRetentionDays'], by: 'environment' } }),
    ]);

    const signIn = await fetch(collector.signInLink() ?? '', { redirect: 'manual' });
    const cookie = signIn.headers.get('set-cookie')?.split(';')[0] ?? '';
    const settings = await fetch(`http://localhost:${port}/v1/settings`, { headers: { cookie } });
    expect(await settings.json()).toMatchObject({ rawRetentionDays: 14, rawRetentionDaysSetByEnvironment: true });
  });

  it('refuses what it cannot use, before connecting', async () => {
    await expect(startMongoCollector({ uri: 'postgres://localhost/db', appId: APP_ID })).rejects.toThrow(
      'must start with mongodb://',
    );
    await expect(startMongoCollector({ uri: backing.databaseUrl, appId: 'mybot' })).rejects.toThrow(
      'appId must be your Discord application ID',
    );
    await expect(startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, mode: 'audit' })).rejects.toThrow(
      'needs auditKey',
    );
    await expect(startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, database: 'a.b' })).rejects.toThrow(
      'database must be a MongoDB database name',
    );
    for (const rawRetentionDays of [6, 91, 14.5, Number.NaN]) {
      await expect(startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, rawRetentionDays })).rejects.toThrow(
        'rawRetentionDays must be a whole number of days from 7 to 90',
      );
    }
    const short = Buffer.alloc(16).toString('base64');
    await expect(
      startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, mode: 'audit', auditKey: short }),
    ).rejects.toThrow('auditKey must be 32 random bytes');
    await expect(startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, settingsKey: short })).rejects.toThrow(
      'settingsKey must be 32 random bytes',
    );
    await expect(
      startMongoCollector({ uri: backing.databaseUrl, appId: APP_ID, dashboard: { publicUrl: 'stats.example.com' } }),
    ).rejects.toThrow('dashboard.publicUrl must be a URL');
  });
});
