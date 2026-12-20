import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, errorText, onUnauthorized, request } from '../src/api';

afterEach(() => {
  vi.unstubAllGlobals();
  onUnauthorized(() => undefined);
});

const answer = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

describe('failed requests', () => {
  it('goes back to sign-in when a session is refused, but not for a wrong read key', async () => {
    const signedOut = vi.fn();
    onUnauthorized(signedOut);
    vi.stubGlobal('fetch', answer(401, { error: 'unauthorized' }));
    await expect(api('/v1/query', { body: {} })).rejects.toBeInstanceOf(ApiError);
    expect(signedOut).toHaveBeenCalledTimes(1);
    await expect(api('/auth/read-key', { body: { key: 'x' } })).rejects.toBeInstanceOf(ApiError);
    expect(signedOut).toHaveBeenCalledTimes(1);
  });

  it('keeps the request ID and names the fields that were refused', async () => {
    vi.stubGlobal('fetch', answer(500, { error: 'internal', requestId: 'req-7' }));
    const failed = await api('/v1/query', { body: {} }).catch((e: unknown) => e);
    expect(failed).toMatchObject({ status: 500, code: 'internal', requestId: 'req-7' });
    expect(errorText(failed)).toBe('The collector ran into an error.');

    vi.stubGlobal('fetch', answer(400, { error: 'invalid_request', issues: [{ path: ['webhookUrl'] }] }));
    const invalid = await api('/v1/alerts', { body: {} }).catch((e: unknown) => e);
    expect(errorText(invalid)).toBe('Please check the webhook URL and try again.');
    expect(errorText(new ApiError(400, 'invalid_request'))).toBe('Please check the values and try again.');
    expect(errorText(new ApiError(429, 'rate_limited'))).toBe('Too many attempts. Wait a minute and try again.');
    expect(errorText(new ApiError(400, 'invalid_request', { fields: ['constructor'] }))).toBe(
      'Please check constructor and try again.',
    );
  });

  it('says what went wrong in words, never as a bare code', async () => {
    // The collector's own explanation wins (a webhook Discord refused).
    vi.stubGlobal('fetch', answer(502, { error: 'webhook_failed', message: 'Discord answered 404 (Unknown Webhook)' }));
    expect(errorText(await api('/v1/alerts/1/test', { body: {} }).catch((e: unknown) => e))).toBe(
      'Discord answered 404 (Unknown Webhook)',
    );
    // A proxy's error page has no code.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Bad gateway</html>', { status: 502 })),
    );
    const proxied = await api('/v1/query', { body: {} }).catch((e: unknown) => e);
    expect(proxied).toMatchObject({ status: 502, code: 'http_502' });
    expect(errorText(proxied)).toBe('The collector ran into an error.');
    // No answer at all: fetch rejects with a TypeError.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    expect(errorText(await api('/v1/query', { body: {} }).catch((e: unknown) => e))).toBe(
      "Couldn't reach the collector. Check your connection and try again.",
    );
    expect(errorText(new ApiError(404, 'not_found'))).toBe(
      'It no longer exists. Reload the page to see what is there now.',
    );
    expect(errorText(new ApiError(403, 'not_a_team_member'))).toBe(
      'Only the app owner and its team members can do this.',
    );
    expect(errorText(new ApiError(400, 'nothing_to_erase'))).toBe('The request failed (nothing_to_erase).');
    expect(errorText(new ApiError(400, 'invalid_request', { fields: ['guild'] }))).toBe(
      'Please check the server ID and try again.',
    );
  });

  it('sends the confirmation headers an export needs and hands back the file', async () => {
    const fetch = vi.fn(async () => new Response('time,user_id\n', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const res = await request('/v1/audit/export.csv', { headers: { 'x-shardlens-confirm': 'export-audit-log' } });
    expect(await res.text()).toBe('time,user_id\n');
    expect(fetch).toHaveBeenCalledWith(
      '/v1/audit/export.csv',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ 'x-shardlens-confirm': 'export-audit-log' }),
      }),
    );
  });
});
