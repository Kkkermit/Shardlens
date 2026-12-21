import { newHistogram, observe, uuidv7 } from '@shardlens/core';
import type { EventInput } from '@shardlens/schema';
import { type Client, RESTEvents } from 'discord.js';
import type { InteractionTracker } from './interactions.js';
import { normaliseRoute } from './route.js';
import { clamped, clampedInt } from './values.js';

type RestWindowInput = Extract<EventInput, { type: 'rest_window' }>;
type RestRow = RestWindowInput['rows'][number];

/** Bucketed route @discordjs/rest uses for every initial interaction response. */
const CALLBACK_ROUTE = '/interactions/:id/:token/callback';
/** Interaction callback type for "open a modal". */
const MODAL = 9;
/** The wire format's limit per `rest_window`: one row more and the collector rejects the whole window. */
const MAX_ROWS = 2_000;
/** Rows held back for `(other)`, so calls on routes past the limit still count under their method and status. */
const OVERFLOW_ROWS = 100;
const OVERFLOW_ROUTE = '(other)';
/** The wire format's cap on a rate limit's waits: 30 days, in milliseconds. */
const MAX_WAIT_MS = 2_592_000_000;
const MINUTE_MS = 60_000;

type Rest = Client['rest'];
type MakeRequest = Rest['options']['makeRequest'];
type ResponseListener = (...args: Parameters<Parameters<Rest['on']>[1]>) => void;

/** A real WHATWG `Response`. Only these are true clones that are safe to read or cancel. */
function isWebResponse(value: unknown): value is Response {
  return typeof Response !== 'undefined' && value instanceof Response;
}

/**
 * Where each Shardlens `makeRequest` wrapper sends calls on to. Kept outside the wrapper so a wrapper that is no longer
 * on top (a second Shardlens on the same client installed after it) can still be spliced out of the chain.
 */
const nextRequest = new WeakMap<MakeRequest, { next: MakeRequest }>();

export interface RestHooks {
  /**
   * The collector's `rest_window` events: one for each minute that has ended since the last drain, and with `all`,
   * the current minute's calls so far. A window never spans two minutes, so it lands in the minute its calls were made.
   */
  drain(all: boolean): RestWindowInput[];
  /** With `exporting`, the calls since the last call of this, for exporters; `undefined` when there were none. */
  drainRecent(): RestWindowInput | undefined;
  uninstall(): void;
}

/** REST calls counted from `start` on, by method, route and status. */
class Window {
  readonly start: number;
  #rows = new Map<string, RestRow>();
  #invalid = { count401: 0, count403: 0, count429: 0, shared429: 0 };

  constructor(start: number) {
    this.start = start;
  }

  /**
   * Counts one call (`sharedLimit`: a 429 from a shared rate limit). False when its row didn't fit within the wire
   * limit, so it wasn't counted.
   */
  record(method: string, route: string, status: number, retries: number, ms: number | undefined, sharedLimit: boolean) {
    if (status === 401) this.#invalid.count401++;
    else if (status === 403) this.#invalid.count403++;
    else if (status === 429) {
      if (sharedLimit) this.#invalid.shared429++;
      else this.#invalid.count429++;
    }
    let row = this.#rows.get(`${method} ${route} ${status}`);
    if (!row) {
      const kept = this.#rows.size < MAX_ROWS - OVERFLOW_ROWS ? route : OVERFLOW_ROUTE;
      const key = `${method} ${kept} ${status}`;
      row = this.#rows.get(key);
      if (!row) {
        if (this.#rows.size >= MAX_ROWS) return false;
        row = { method, route: kept, status, count: 0, retries: 0, latency: newHistogram() };
        this.#rows.set(key, row);
      }
    }
    row.count++;
    row.retries += retries;
    if (ms !== undefined) observe(row.latency, ms);
    return true;
  }

  /** The window as an event that ends at `end` and is stamped `ts`, or `undefined` when no call came. */
  event(end: number, ts: number): RestWindowInput | undefined {
    const i = this.#invalid;
    if (this.#rows.size === 0 && i.count401 + i.count403 + i.count429 + i.shared429 === 0) return undefined;
    // A clock stepped back can put `ts` before the start: the event stays in the window's own minute.
    const at = Math.max(ts, this.start);
    return {
      id: uuidv7(at),
      ts: at,
      type: 'rest_window',
      windowMs: Math.max(1, end - this.start),
      rows: [...this.#rows.values()],
      invalid: i,
    };
  }
}

/**
 * REST instrumentation through public hooks only: the `response`, `rateLimited` and `invalidRequestWarning` events,
 * plus a wrapper around the documented `makeRequest` option for latency.
 *
 * Safety: in Node, @discordjs/rest's default (undici) strategy passes the listener a *shallow copy* whose body is the
 * same stream discord.js reads. Reading or cancelling it would break the bot, so bodies are only touched when the
 * argument is a genuine `Response` clone (global `fetch`, Bun, Deno). See ADR 0009.
 */
export function installRestHooks(
  client: Client,
  opts: {
    tracker: InteractionTracker | undefined;
    enqueue: (event: EventInput, priority: 0 | 1 | 2 | 3) => void;
    count: (name: string, error?: unknown) => void;
    safe: <A extends unknown[]>(name: string, fn: (...args: A) => void | Promise<void>) => (...args: A) => void;
    /** Count calls in windows by the minute for the collector: off when REST metrics are turned off. */
    windows: boolean;
    /** Also count them in a window for exporters, which take REST calls more often than the collector. */
    exporting: boolean;
  },
): RestHooks {
  const rest = client.rest;
  const timings = new WeakMap<object, number>();
  const now = Date.now();
  let minute = new Window(now);
  let minuteEnd = (Math.floor(now / MINUTE_MS) + 1) * MINUTE_MS;
  /** Windows of minutes that have ended, waiting for the next drain. */
  const ended: RestWindowInput[] = [];
  let recent = opts.exporting ? new Window(now) : undefined;

  /**
   * Ends the window when its minute is over, before a call from a later minute is counted in it. It is stamped with
   * its minute's last millisecond, so the collector counts it in that minute.
   */
  const roll = (at: number) => {
    if (at < minuteEnd) return;
    const event = minute.event(minuteEnd, minuteEnd - 1);
    if (event) ended.push(event);
    minute = new Window(Math.floor(at / MINUTE_MS) * MINUTE_MS);
    minuteEnd = minute.start + MINUTE_MS;
  };

  const onResponse: ResponseListener = opts.safe('restResponse', async (request, response) => {
    const status = response.status;
    if (opts.windows) {
      const method = String(request.method ?? 'GET')
        .toUpperCase()
        .slice(0, 8);
      const headersRef = request.options?.headers;
      const ms = headersRef && typeof headersRef === 'object' ? timings.get(headersRef) : undefined;
      const route = normaliseRoute(request.route);
      const retries = request.retries ?? 0;
      const sharedLimit = status === 429 && response.headers.get('x-ratelimit-scope') === 'shared';
      roll(Date.now());
      let counted = minute.record(method, route, status, retries, ms, sharedLimit);
      if (recent) counted = recent.record(method, route, status, retries, ms, sharedLimit) && counted;
      if (!counted) opts.count('rest_rows_full');
    }

    const webClone = isWebResponse(response) ? response : undefined;
    // @discordjs/rest gives every `response` listener the same clone, so it is the bot's too when the bot listens.
    const shared = rest.listenerCount(RESTEvents.Response) > 1;
    let bodyHandled = false;

    if (request.route === CALLBACK_ROUTE && opts.tracker) {
      // The raw path holds the interaction token: read only the ID from it, in memory, and never store the path.
      const id = /^\/interactions\/(\d{17,20})\//.exec(String(request.path))?.[1];
      if (id) {
        const body = request.data?.body as
          { type?: unknown; data?: { flags?: unknown; custom_id?: unknown } } | undefined;
        const type = typeof body?.type === 'number' ? body.type : undefined;
        const flags = typeof body?.data?.flags === 'number' ? body.data.flags : 0;
        const created = Number((BigInt(id) >> 22n) + 1420070400000n);
        const ackMs = Math.max(0, Date.now() - created);
        if (status >= 200 && status < 300) {
          opts.tracker.responded(id, {
            outcome: 'ok',
            ackMs,
            ...(type !== undefined ? { responseType: type } : {}),
            deferred: type === 5 || type === 6,
            ephemeral: (flags & 64) === 64,
            ...(type === MODAL && typeof body?.data?.custom_id === 'string'
              ? { modalCustomId: body.data.custom_id }
              : {}),
          });
        } else {
          let code: number | undefined;
          if (webClone) {
            bodyHandled = true;
            // Our own copy when others listen: reading the shared clone would leave them an unusable body.
            let source: Response | undefined = webClone;
            if (shared) {
              try {
                source = webClone.clone();
              } catch {
                source = undefined; // another listener already read it
              }
            }
            const err = (await source?.json().catch(() => undefined)) as { code?: unknown } | undefined;
            code = Number.isSafeInteger(err?.code) ? (err?.code as number) : undefined;
          }
          const timedOut = code === 10062 || (code === undefined && status === 404);
          opts.tracker.responded(id, {
            outcome: timedOut ? 'timeout' : 'error',
            ackMs,
            ...(code !== undefined ? { errorCode: code } : timedOut ? { errorCode: 10062 } : {}),
          });
        }
      }
    }

    // Free the tee'd copy of real clones so discord.js isn't holding every response twice, unless another listener
    // may still read it.
    if (webClone && !shared && !bodyHandled && !webClone.bodyUsed) await webClone.body?.cancel().catch(() => undefined);
  });

  const onRateLimited = opts.safe(
    'rateLimited',
    (info: {
      global: boolean;
      scope?: string;
      route: string;
      method: string;
      limit: number;
      retryAfter: number;
      sublimitTimeout?: number;
    }) => {
      // @discordjs/rest emits this only when it holds a request back, and always with `scope: 'user'`: a global wait
      // shows only in `global`. 429 responses are counted in the REST window instead.
      const scope = info.global ? 'global' : info.scope === 'shared' ? 'shared' : 'user';
      opts.enqueue(
        {
          id: uuidv7(),
          ts: Date.now(),
          type: 'rate_limit',
          scope,
          global: Boolean(info.global),
          route: normaliseRoute(info.route),
          method: String(info.method).toUpperCase().slice(0, 8),
          limit: clampedInt(info.limit, Number.MAX_SAFE_INTEGER) ?? 0,
          retryAfter: clamped(info.retryAfter, MAX_WAIT_MS) ?? 0,
          sublimitTimeout: clamped(info.sublimitTimeout, MAX_WAIT_MS) ?? 0,
        },
        2,
      );
    },
  );

  const onInvalid = opts.safe('invalidRequestWarning', (info: { count: number; remainingTime: number }) => {
    opts.enqueue(
      {
        id: uuidv7(),
        ts: Date.now(),
        type: 'invalid_request_warning',
        count: clampedInt(info.count, Number.MAX_SAFE_INTEGER) ?? 0,
        remainingTime: clamped(info.remainingTime, MAX_WAIT_MS) ?? 0,
      },
      2,
    );
  });

  rest.on(RESTEvents.Response, onResponse);
  rest.on(RESTEvents.RateLimited, onRateLimited);
  rest.on(RESTEvents.InvalidRequestWarning, onInvalid);

  // Time every HTTP call through the documented `makeRequest` option. The same `headers` object reaches the
  // `response` event, so it links timing to the bucketed route without reading any header.
  const restOptions = rest.options as { makeRequest: MakeRequest };
  const link = { next: restOptions.makeRequest };
  const wrapped: MakeRequest = async (url, init) => {
    const started = performance.now();
    try {
      return await link.next(url, init);
    } finally {
      try {
        const ref = init?.headers;
        if (ref && typeof ref === 'object') timings.set(ref, performance.now() - started);
      } catch (error) {
        opts.count('makeRequest', error);
      }
    }
  };
  nextRequest.set(wrapped, link);
  restOptions.makeRequest = wrapped;

  return {
    drain(all) {
      const at = Date.now();
      roll(at);
      const event = all ? minute.event(at, at) : undefined;
      if (event) {
        ended.push(event);
        minute = new Window(at);
      }
      return ended.splice(0);
    },
    drainRecent() {
      if (!recent) return undefined;
      const at = Date.now();
      const event = recent.event(at, at);
      recent = new Window(at);
      return event;
    },
    uninstall() {
      rest.off(RESTEvents.Response, onResponse);
      rest.off(RESTEvents.RateLimited, onRateLimited);
      rest.off(RESTEvents.InvalidRequestWarning, onInvalid);
      if (restOptions.makeRequest === wrapped) {
        restOptions.makeRequest = link.next;
        return;
      }
      // Another Shardlens wrapped ours: take ours out of the middle of the chain.
      for (let outer = nextRequest.get(restOptions.makeRequest); outer; outer = nextRequest.get(outer.next)) {
        if (outer.next === wrapped) {
          outer.next = link.next;
          return;
        }
      }
    },
  };
}
