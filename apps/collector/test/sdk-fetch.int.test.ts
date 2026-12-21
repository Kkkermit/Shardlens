import { gzipSync } from 'node:zlib';
import { uuidv7 } from '@shardlens/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jsonLog } from '../src/log.js';
import { sdkFetch } from '../src/sdk-api/fetch.js';
import { KeyStore } from '../src/security/auth.js';
import { envelope, type Harness, INGEST_KEY, interaction, onPostgres, sdkHasher, startHarness } from './harness.js';

let h: Harness;
let lean: typeof fetch;

beforeAll(async () => {
  h = await startHarness();
  lean = sdkFetch(
    { config: h.config, store: h.store, keys: new KeyStore(h.store), live: h.live },
    INGEST_KEY,
    jsonLog('silent'),
  );
});

afterAll(async () => {
  await h?.close();
});

interface Sent {
  method?: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}

interface Got {
  status: number;
  body: unknown;
}

/** The request as the collector's server answers it, over HTTP from an SDK holding the ingest key. */
async function viaServer(sent: Sent, key = INGEST_KEY): Promise<Got> {
  const res = await h.app.inject({
    method: sent.method ?? 'GET',
    url: sent.path,
    headers: { authorization: `Bearer ${key}`, ...sent.headers },
    ...(sent.body === undefined ? {} : { payload: sent.body }),
  });
  return { status: res.statusCode, body: res.json() };
}

/** The request as the in-bot collector's `fetch` answers it with no server: signed in whatever it carries. */
async function viaFetch(sent: Sent, answer = lean): Promise<Got> {
  const res = await answer(`http://localhost${sent.path}`, {
    method: sent.method ?? 'GET',
    headers: { authorization: 'Bearer slk_ingest_in_process', ...sent.headers },
    ...(sent.body === undefined ? {} : { body: sent.body }),
  });
  return { status: res.status, body: await res.json() };
}

/** Sends one request to the server and the other to the fetch: built apart, so each path stores its own events. */
async function same(make: () => Sent | Promise<Sent>): Promise<Got> {
  const server = await viaServer(await make());
  expect(await viaFetch(await make())).toEqual(server);
  return server;
}

/** A batch the wire format takes, for requests refused for something else. */
const one = () => envelope([{ id: uuidv7(), ts: Date.now(), type: 'custom', name: 'one', props: {} }]);

const batch = (body: unknown, headers: Record<string, string> = {}): Sent => ({
  method: 'POST',
  path: '/v1/ingest',
  headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', ...headers },
  body: gzipSync(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))),
});

const erase = (body: unknown): Sent => ({
  method: 'POST',
  path: '/v1/privacy/erase',
  headers: { 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

describe('the in-bot fetch without a server answers as the server does', () => {
  it('a batch, and the same batch sent again', async () => {
    const { hasher, period } = await sdkHasher(h.app);
    const make = async () =>
      envelope([
        interaction((await hasher.hash('710000000000000001', period))!),
        interaction((await hasher.hash('710000000000000002', period))!, { outcome: 'error' }),
        { id: uuidv7(), ts: Date.now(), type: 'custom', name: 'parity', props: {} },
      ]);
    const [forServer, forFetch] = [batch(await make()), batch(await make())];
    const first = await viaServer(forServer);
    expect(first).toEqual({ status: 202, body: { accepted: 3, duplicates: 0, rejected: [] } });
    expect(await viaFetch(forFetch)).toEqual(first);
    const again = await viaServer(forServer);
    expect(again).toEqual({ status: 202, body: { accepted: 0, duplicates: 3, rejected: [] } });
    expect(await viaFetch(forFetch)).toEqual(again);
  });

  it('a body that is not JSON, not gzip, or in another encoding', async () => {
    expect(await same(() => batch('{"v":1,'))).toEqual({ status: 400, body: { error: 'invalid_json' } });
    expect(await same(() => batch('{"__proto__":{"polluted":true},"v":1}'))).toEqual({
      status: 400,
      body: { error: 'invalid_json' },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const notGzip = { ...batch(one()), body: Buffer.from(JSON.stringify(one())) };
    expect(await same(() => notGzip)).toEqual({ status: 400, body: { error: 'invalid_encoding' } });
    expect(await same(() => batch(one(), { 'content-encoding': 'br' }))).toEqual({
      status: 415,
      body: { error: 'unsupported_encoding' },
    });
    expect(await same(() => ({ ...batch(one()), headers: { 'content-type': 'text/csv' } }))).toEqual({
      status: 415,
      body: { error: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' },
    });
  });

  it('a body too large, gzipped or as sent', async () => {
    const bomb: Sent = { ...batch(''), body: gzipSync(Buffer.alloc(6 * 1024 * 1024)) };
    expect(await same(() => bomb)).toEqual({ status: 413, body: { error: 'body_too_large' } });
    const big: Sent = {
      ...batch(''),
      headers: { 'content-type': 'application/json' },
      body: Buffer.alloc(2 * 1024 * 1024, 32),
    };
    expect(await same(() => big)).toEqual({ status: 413, body: { error: 'FST_ERR_CTP_BODY_TOO_LARGE' } });
  });

  it('a batch the wire format refuses, with the same issues', async () => {
    const answer = await same(() => batch({ ...envelope([]), sdk: undefined, events: 'none' }));
    expect(answer).toMatchObject({ status: 400, body: { error: 'invalid_batch', issues: expect.any(Array) } });
  });

  it('a batch for another app, or in audit mode while the app is not', async () => {
    const app = { id: '998877665544332211', env: 'production', release: '2.4.1' };
    expect(await same(() => batch({ ...one(), app }))).toEqual({ status: 403, body: { error: 'app_mismatch' } });
    const audit = () => batch({ ...one(), mode: 'audit' });
    expect(await same(audit)).toEqual({ status: 400, body: { error: 'audit_mode_disabled' } });
  });

  it('events too old for their table, refused one by one', async () => {
    const old = Date.now() - 40 * 86_400_000;
    const make = () =>
      batch(
        envelope([
          { id: uuidv7(old), ts: old, type: 'custom', name: 'old', props: {} },
          { id: uuidv7(), ts: Date.now() + 3 * 86_400_000, type: 'custom', name: 'later', props: {} },
          { id: uuidv7(), ts: Date.now(), type: 'custom', name: 'now', props: {} },
        ]),
      );
    expect(await same(make)).toEqual({
      status: 202,
      body: {
        accepted: 1,
        duplicates: 0,
        rejected: [
          { index: 0, reason: 'too_old' },
          { index: 1, reason: 'in_future' },
        ],
      },
    });
  });

  it('the config, with salts the SDK can hash with', async () => {
    const strip = ({ status, body }: Got) => ({ status, body: { ...(body as object), serverTime: undefined } });
    const server = await viaServer({ path: '/v1/config' });
    const fetched = await viaFetch({ path: '/v1/config' });
    expect(strip(fetched)).toEqual(strip(server));
    expect(server.body).toMatchObject({ v: 1, mode: 'privacy', salts: expect.arrayContaining([expect.anything()]) });
    const head = await lean('http://localhost/v1/config', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const res = await lean('http://localhost/v1/config');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
  });

  it('an erasure, and the requests to erase it refuses', async () => {
    const { hasher, period } = await sdkHasher(h.app);
    // Each path erases a user it stored itself, so both find the same number of rows.
    const ids = ['720000000000000001', '720000000000000002'];
    const hashes = await Promise.all(ids.map(async (id) => (await hasher.hash(id, period))!));
    expect((await viaServer(batch(envelope([interaction(hashes[0]!)])))).status).toBe(202);
    expect((await viaFetch(batch(envelope([interaction(hashes[1]!)])))).status).toBe(202);
    const server = await viaServer(erase({ userHashes: [hashes[0]] }));
    expect(server).toMatchObject({ status: 200, body: { erased: expect.any(Number) } });
    expect((server.body as { erased: number }).erased).toBeGreaterThan(0);
    expect(await viaFetch(erase({ userHashes: [hashes[1]] }))).toEqual(server);

    expect(await same(() => erase({ userId: '720000000000000003' }))).toEqual({
      status: 400,
      body: { error: 'raw_id_only_in_audit_mode' },
    });
    expect(await same(() => erase({}))).toEqual({ status: 400, body: { error: 'nothing_to_erase' } });
    expect(await same(() => erase({ userHashes: ['h1:x'], extra: true }))).toMatchObject({
      status: 400,
      body: { error: 'invalid_request', issues: expect.any(Array) },
    });
    expect(await same(() => erase('{"userHashes":'))).toEqual({
      status: 400,
      body: { error: 'FST_ERR_CTP_INVALID_JSON_BODY' },
    });
    expect(await same(() => erase(''))).toEqual({ status: 400, body: { error: 'FST_ERR_CTP_EMPTY_JSON_BODY' } });
    expect(await same(() => erase({ userHashes: ['h1:2026-01:\u0000'] }))).toEqual({
      status: 400,
      body: { error: 'invalid_request' },
    });
  });

  it('a path the SDK does not call', async () => {
    expect(await same(() => ({ path: '/v1/nothing-here' }))).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('a key that is no longer valid', async () => {
    const revoked = `slk_ingest_${'Z'.repeat(43)}`;
    const keyless = sdkFetch(
      { config: h.config, store: h.store, keys: new KeyStore(h.store), live: h.live },
      revoked,
      jsonLog('silent'),
    );
    for (const sent of [{ path: '/v1/config' }, batch(one()), erase({ userHashes: [] })]) {
      const server = await viaServer(sent, revoked);
      expect(server).toEqual({ status: 401, body: { error: 'unauthorized' } });
      expect(await viaFetch(sent, keyless)).toEqual(server);
    }
  });
});

describe('the in-bot fetch without a server', () => {
  it('reaches nothing but the three routes the SDK calls', async () => {
    for (const path of [
      '/v1/query',
      '/v1/meta',
      '/v1/settings',
      '/v1/keys',
      '/v1/audit/log',
      '/auth/me',
      '/readyz',
      '/',
    ]) {
      expect(await viaFetch({ path })).toEqual({ status: 404, body: { error: 'not_found' } });
    }
    const wrong = await lean('http://localhost/v1/ingest');
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('POST');
  });

  it('stores what it accepts where the server reads it', async () => {
    const { hasher, period } = await sdkHasher(h.app);
    const user = (await hasher.hash('730000000000000001', period))!;
    const sent = batch(envelope([interaction(user, { command: 'fetched' })]));
    expect(await viaFetch(sent)).toMatchObject({ status: 202, body: { accepted: 1 } });
    const stored = onPostgres
      ? (await h.db.query("SELECT count(*)::int AS n FROM interactions WHERE command = 'fetched'")).rows[0].n
      : await h.mongo.c.interactions.countDocuments({ command: 'fetched' });
    expect(stored).toBe(1);
  });
});
