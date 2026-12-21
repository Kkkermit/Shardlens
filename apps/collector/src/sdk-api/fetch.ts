import { containsNul } from '@shardlens/schema';
import { parse as parseJson } from 'secure-json-parse';
import { AppStateCache } from '../ingest/app-state.js';
import type { Log } from '../log.js';
import type { Deps } from '../server.js';
import { type Answer, BODY_LIMIT } from './answer.js';
import { sdkConfig } from './config.js';
import { EraseBody, erase } from './erase.js';
import { INGEST_BODY_LIMIT, ingestHandler } from './ingest.js';

const UNAUTHORIZED: Answer = { status: 401, body: { error: 'unauthorized' } };
const INVALID_REQUEST: Answer = { status: 400, body: { error: 'invalid_request' } };
// What the collector's server answers when Fastify refuses a body before the route sees it: server.ts's error handler
// passes Fastify's code on.
const TOO_LARGE: Answer = { status: 413, body: { error: 'FST_ERR_CTP_BODY_TOO_LARGE' } };
const NOT_JSON: Answer = { status: 415, body: { error: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' } };
const EMPTY_JSON: Answer = { status: 400, body: { error: 'FST_ERR_CTP_EMPTY_JSON_BODY' } };
const INVALID_JSON: Answer = { status: 400, body: { error: 'FST_ERR_CTP_INVALID_JSON_BODY' } };

interface Route {
  methods: readonly string[];
  perMinute: number;
  answer(request: Request, nulInQuery: boolean): Promise<Answer>;
}

const isJson = (request: Request) =>
  request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';

/**
 * The body as Fastify reads a JSON route's: `undefined` when there is none, else the bytes, or what Fastify answers
 * instead (a body that isn't JSON, or is larger than `limit`).
 */
async function readBody(request: Request, limit: number): Promise<{ bytes: Buffer | undefined } | Answer> {
  const bytes = Buffer.from(await request.arrayBuffer());
  if (!request.headers.has('content-type') && bytes.length === 0) return { bytes: undefined };
  if (!isJson(request)) return NOT_JSON;
  if (bytes.length > limit) return TOO_LARGE;
  return { bytes };
}

/** `promise`, or a rejection with the signal's reason as soon as it aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * A `fetch` that answers the three routes the SDK calls (`/v1/config`, `/v1/ingest` and `/v1/privacy/erase`), signed
 * in with the app's `ingestKey` whatever the request carries, with no HTTP server: for a bot that serves no dashboard
 * (ADR 0025). The routes' own code answers (`sdk-api/`), and the checks Fastify makes before them are made here, so the
 * SDK gets the answers the collector's server gives. Any other path is a 404, and another method a 405. As `fetch`
 * does, it rejects with the signal's reason once the request's signal aborts, even while the answer is still being
 * worked out.
 */
export function sdkFetch(deps: Deps, ingestKey: string, log: Log): typeof fetch {
  const ingest = ingestHandler(deps, new AppStateCache(deps.store));
  const verify = () => deps.keys.verify(ingestKey, 'ingest');

  /** Each route's methods, the requests a minute its Fastify route allows, and its answer once that allows it. */
  const routes = new Map<string, Route>([
    [
      '/v1/config',
      {
        methods: ['GET', 'HEAD'],
        perMinute: 120,
        async answer(_request, nulInQuery) {
          if (nulInQuery) return INVALID_REQUEST;
          const auth = await verify();
          return auth ? sdkConfig(deps, auth) : UNAUTHORIZED;
        },
      },
    ],
    [
      '/v1/ingest',
      {
        methods: ['POST'],
        perMinute: 3_000,
        async answer(request, nulInQuery) {
          // Checked before the body is read, as the route does.
          const auth = await verify();
          if (!auth) return UNAUTHORIZED;
          const read = await readBody(request, INGEST_BODY_LIMIT);
          if (!('bytes' in read)) return read;
          if (nulInQuery) return INVALID_REQUEST;
          const contentEncoding = request.headers.get('content-encoding') ?? undefined;
          return ingest(auth, { body: read.bytes ?? Buffer.alloc(0), contentEncoding, log });
        },
      },
    ],
    [
      '/v1/privacy/erase',
      {
        methods: ['POST'],
        perMinute: 60,
        async answer(request, nulInQuery) {
          const read = await readBody(request, BODY_LIMIT);
          if (!('bytes' in read)) return read;
          let body: unknown;
          if (read.bytes !== undefined) {
            if (read.bytes.length === 0) return EMPTY_JSON;
            try {
              body = parseJson(read.bytes.toString('utf8'), { protoAction: 'error', constructorAction: 'error' });
            } catch {
              return INVALID_JSON;
            }
          }
          if (nulInQuery || containsNul(body)) return INVALID_REQUEST;
          // As server.ts's error handler answers the ZodError the route's parse throws.
          const parsed = EraseBody.safeParse(body ?? {});
          if (!parsed.success) {
            return { status: 400, body: { error: 'invalid_request', issues: parsed.error.issues.slice(0, 20) } };
          }
          const auth = await verify();
          return auth ? erase(deps, parsed.data, { appId: auth.appId, via: 'sdk' }) : UNAUTHORIZED;
        },
      },
    ],
  ]);

  // Counted as @fastify/rate-limit counts: a window starts with its first request.
  const windows = new Map<string, { count: number; endsAt: number }>();
  /** Seconds until the route takes requests again, when it has taken its fill for this window. */
  const limited = (path: string, perMinute: number): number | undefined => {
    const now = Date.now();
    let window = windows.get(path);
    if (!window || now >= window.endsAt) {
      window = { count: 0, endsAt: now + 60_000 };
      windows.set(path, window);
    }
    return ++window.count > perMinute ? Math.ceil((window.endsAt - now) / 1_000) : undefined;
  };

  const answer = async (request: Request, url: URL): Promise<Answer> => {
    const route = routes.get(url.pathname);
    if (!route) return { status: 404, body: { error: 'not_found' } };
    if (!route.methods.includes(request.method)) {
      return { status: 405, headers: { allow: route.methods.join(', ') }, body: { error: 'method_not_allowed' } };
    }
    const wait = limited(url.pathname, route.perMinute);
    if (wait !== undefined) {
      return { status: 429, headers: { 'retry-after': String(wait) }, body: { error: 'rate_limited' } };
    }
    return route.answer(request, containsNul(Object.fromEntries(url.searchParams)));
  };

  let requests = 0;
  /** What server.ts's error handler answers for an error a route throws. */
  const failed = (error: unknown, request: Request, route: string): Answer => {
    const refused = deps.store.refusedInput(error);
    if (refused !== undefined) {
      log.warn({ code: refused, route }, 'input refused by the database');
      return INVALID_REQUEST;
    }
    const requestId = `req-${(++requests).toString(36)}`;
    log.error({ err: error, reqId: requestId, method: request.method, route }, 'request failed');
    return { status: 500, body: { error: 'internal', requestId } };
  };

  return async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const url = new URL(request.url);
    const result = await untilAborted(
      answer(request, url).catch((error: unknown) => failed(error, request, url.pathname)),
      request.signal,
    );
    const headers = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...result.headers,
    });
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(result.body), {
      status: result.status,
      headers,
    });
  };
}
