import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/env.js';
import type { LiveHub } from '../src/live.js';
import { jsonLog } from '../src/log.js';
import { sdkFetch } from '../src/sdk-api/fetch.js';
import type { KeyAuth, KeyStore } from '../src/security/auth.js';
import type { AppRecord, Store, WriteResult } from '../src/storage/store.js';

const APP_ID = '1234567890123456789';
const AUTH: KeyAuth = { keyId: 'key', appId: APP_ID, scope: 'ingest' };

/** A store that holds one app in privacy mode, and writes batches as `write` says. */
function fake(opts: { verify?: () => Promise<KeyAuth | undefined>; write?: () => Promise<WriteResult> } = {}) {
  const lines: Record<string, unknown>[] = [];
  const store = {
    now: () => Date.now(),
    refusedInput: (error: unknown) => ((error as { code?: unknown }).code === 'REFUSED' ? 'REFUSED' : undefined),
    apps: {
      get: async (appId: string) => {
        if (appId === 'refused') throw Object.assign(new Error('refused'), { code: 'REFUSED' });
        return { mode: 'privacy', rawRetentionDays: 35, saltPeriod: 'month' } as AppRecord;
      },
    },
    salts: { livePeriods: async () => new Set<string>() },
    ingest: {
      write: opts.write ?? (async () => ({ accepted: 0, duplicates: 0, rejected: [], stored: new Set<string>() })),
    },
  } as unknown as Store;
  const fetch = sdkFetch(
    {
      config: {} as Config,
      store,
      keys: { verify: opts.verify ?? (async () => AUTH) } as unknown as KeyStore,
      live: { bump: () => undefined } as unknown as LiveHub,
    },
    `slk_ingest_${'A'.repeat(43)}`,
    jsonLog('error', (line) => lines.push(JSON.parse(line) as Record<string, unknown>)),
  );
  return { fetch, lines };
}

const batch = (appId = APP_ID) =>
  gzipSync(
    JSON.stringify({
      v: 1,
      mode: 'privacy',
      sdk: { name: '@shardlens/discordjs', version: '1.0.0' },
      app: { id: appId, env: 'production', release: '1.0.0' },
      source: { shards: [0], instance: 'test:1' },
      sentAt: new Date().toISOString(),
      events: [{ id: '0190a8f2-5c3e-7b2a-9c4d-1e2f3a4b5c6d', ts: Date.now(), type: 'custom', name: 'x', props: {} }],
    }),
  );

const ingest = (body: Uint8Array, signal?: AbortSignal): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
  body: body as Uint8Array<ArrayBuffer>,
  ...(signal ? { signal } : {}),
});

describe('the in-bot fetch without a server', () => {
  it('answers 404 to a path the SDK does not call, and 405 to a method its route does not take', async () => {
    const { fetch } = fake();
    const missing = await fetch('http://localhost/v1/query', { method: 'POST' });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not_found' });
    const wrong = await fetch('http://localhost/v1/config', { method: 'POST' });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, HEAD');
    expect(await wrong.json()).toEqual({ error: 'method_not_allowed' });
  });

  it('gives up a request whose signal aborts, before or while it is answered', async () => {
    let release: (auth: KeyAuth) => void = () => undefined;
    const { fetch } = fake({ verify: () => new Promise((resolve) => (release = resolve)) });
    const before = AbortSignal.abort(new DOMException('gone', 'AbortError'));
    await expect(fetch('http://localhost/v1/config', { signal: before })).rejects.toThrow('gone');

    const timeout = new AbortController();
    const answer = fetch('http://localhost/v1/ingest', ingest(batch(), timeout.signal));
    timeout.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await expect(answer).rejects.toMatchObject({ name: 'TimeoutError' });
    release(AUTH);
  });

  it('is busy past 16 batches at once, and says when to come back', async () => {
    const waiting: (() => void)[] = [];
    const { fetch } = fake({
      write: () =>
        new Promise((resolve) =>
          waiting.push(() => resolve({ accepted: 0, duplicates: 0, rejected: [], stored: new Set() })),
        ),
    });
    const held = Array.from({ length: 16 }, () => fetch('http://localhost/v1/ingest', ingest(batch())));
    for (let i = 0; i < 50 && waiting.length < 16; i++) await new Promise((r) => setTimeout(r, 10));
    const busy = await fetch('http://localhost/v1/ingest', ingest(batch()));
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('5');
    expect(await busy.json()).toEqual({ error: 'busy' });
    for (const resolve of waiting) resolve();
    expect((await Promise.all(held)).map((res) => res.status)).toEqual(Array(16).fill(202));
  });

  it('answers 500 with a request ID it logs, as the server does, when a route fails', async () => {
    const { fetch, lines } = fake({ write: () => Promise.reject(new Error('connection lost')) });
    const res = await fetch('http://localhost/v1/ingest', ingest(batch()));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; requestId: string };
    expect(body).toEqual({ error: 'internal', requestId: expect.any(String) });
    expect(lines).toEqual([
      expect.objectContaining({
        level: 50,
        msg: 'request failed',
        reqId: body.requestId,
        route: '/v1/ingest',
        err: expect.objectContaining({ message: 'connection lost' }),
      }),
    ]);
  });

  it('answers 400 to a value the database refuses', async () => {
    const { fetch } = fake({ verify: async () => ({ ...AUTH, appId: 'refused' }) });
    const res = await fetch('http://localhost/v1/config');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request' });
  });

  it('takes 60 erasures a minute, as the server does', async () => {
    const { fetch } = fake();
    const erase = () =>
      fetch('http://localhost/v1/privacy/erase', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"userHashes":"none"}',
      });
    for (let i = 0; i < 60; i++) expect((await erase()).status).toBe(400);
    const limited = await erase();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
  });
});
