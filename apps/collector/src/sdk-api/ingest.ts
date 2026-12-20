import { type Event, parseBatch } from '@shardlens/schema';
import { parse as parseJson } from 'secure-json-parse';
import type { AppStateCache } from '../ingest/app-state.js';
import { parseUserHash } from '../ingest/codes.js';
import type { KeyAuth } from '../security/auth.js';
import { auditCipher } from '../security/crypto.js';
import { gunzipBounded } from '../security/gzip.js';
import type { Deps } from '../server.js';
import { ACCEPT_BACK_DAYS, RETENTION_DAYS } from '../storage/retention.js';
import type { IngestContext, IngestItem, WriteResult } from '../storage/store.js';
import type { Answer } from './answer.js';

const MAX_SKEW_MS = 5 * 60_000;
const MAX_FUTURE_MS = 86_400_000;
const MAX_IN_FLIGHT = 16;

/** The largest batch body, as sent (usually gzipped). */
export const INGEST_BODY_LIMIT = 1024 * 1024;

/** A batch as it arrived. */
export interface IngestRequest {
  /** The body, gzipped or not. */
  body: Buffer;
  /** The request's `content-encoding`. */
  contentEncoding: string | undefined;
  /** Where to note what the batch needed: a corrected clock, values the database refused, rejected events. */
  log: { warn(obj: object, msg: string): void };
}

/** For a batch when it and the app are both in audit mode and the audit key is configured. */
interface Audit {
  cipher: ReturnType<typeof auditCipher>;
  oldestMs: number;
}

/**
 * The item as the store gets it: who ran a command never reaches the store in clear. The identity is encrypted with
 * the audit key in audit mode within audit retention, and left out otherwise.
 */
function sealActor(item: IngestItem, audit: Audit | undefined): IngestItem {
  const e = item.event;
  if ((e.type !== 'interaction' && e.type !== 'message_command') || !e.actor) return item;
  const { actor, ...event } = e;
  if (!audit || e.ts < audit.oldestMs) return { index: item.index, event: event as Event };
  const { cipher } = audit;
  const named = actor.username !== undefined || actor.avatar !== undefined;
  return {
    index: item.index,
    event: event as Event,
    actor: {
      lookup: cipher.lookupHash(actor.userId),
      userId: cipher.encrypt(actor.userId),
      profile: named ? cipher.encrypt(JSON.stringify({ username: actor.username, avatar: actor.avatar })) : null,
    },
  };
}

/**
 * `POST /v1/ingest` once the sender's ingest key is checked: SDK batches. One per collector, as it counts the batches
 * in flight and keeps each sending process's clock correction.
 */
export function ingestHandler(
  deps: Deps,
  appState: AppStateCache,
): (auth: KeyAuth, req: IngestRequest) => Promise<Answer> {
  let inFlight = 0;
  // The clock correction last applied to each sending process. Duplicates are found by event ID and time, so a retried
  // batch must get exactly the same correction, not one a few milliseconds of network delay apart.
  const corrections = new Map<string, number>();
  const correction = (sender: string, skew: number) => {
    const last = corrections.get(sender);
    if (last !== undefined && Math.abs(last - skew) < 60_000) return last;
    if (corrections.size >= 10_000) corrections.clear();
    const shift = Math.round(skew / 60_000) * 60_000;
    corrections.set(sender, shift);
    return shift;
  };

  return async (auth, req) => {
    if (inFlight >= MAX_IN_FLIGHT) {
      return { status: 503, headers: { 'retry-after': '5' }, body: { error: 'busy' } };
    }
    inFlight++;
    try {
      let raw = req.body;
      const encoding = String(req.contentEncoding ?? '').toLowerCase();
      if (encoding === 'gzip') {
        try {
          raw = await gunzipBounded(raw);
        } catch (error) {
          // A RangeError is the size guard; anything else is a body that isn't gzip at all.
          if (error instanceof RangeError) return { status: 413, body: { error: 'body_too_large' } };
          return { status: 400, body: { error: 'invalid_encoding' } };
        }
      } else if (encoding && encoding !== 'identity') {
        return { status: 415, body: { error: 'unsupported_encoding' } };
      }

      let body: unknown;
      try {
        // Rejects __proto__ and constructor.prototype keys (prototype-poisoning protection), as Fastify's parser does.
        body = parseJson(raw.toString('utf8'), { protoAction: 'error', constructorAction: 'error' });
      } catch {
        return { status: 400, body: { error: 'invalid_json' } };
      }
      const parsed = parseBatch(body);
      if (!parsed.ok) {
        return { status: 400, body: { error: 'invalid_batch', issues: parsed.issues.slice(0, 20) } };
      }
      const { envelope } = parsed;
      if (envelope.app.id !== auth.appId) return { status: 403, body: { error: 'app_mismatch' } };

      // Who ran what is stored only while the app is in audit mode, so an audit batch checks the mode in the store:
      // switched off from any process, it stops at once, not once this process's copy of the settings expires.
      const appRecord = await appState.app(auth.appId, { fresh: envelope.mode === 'audit' });
      if (envelope.mode === 'audit' && appRecord?.mode !== 'audit') {
        return { status: 400, body: { error: 'audit_mode_disabled' } };
      }

      const now = deps.store.now();
      const skew = now - Date.parse(envelope.sentAt);
      const shift = Math.abs(skew) > MAX_SKEW_MS ? correction(`${auth.appId}:${envelope.source.instance}`, skew) : 0;
      if (shift !== 0) req.log.warn({ skewMs: skew }, 'clock skew corrected for batch');

      const rejected = parsed.errors.map((e) => ({ index: e.index, reason: e.reason }));
      // parseBatch keeps valid events in order; recover each one's position in the submitted array.
      const invalid = new Set(rejected.map((r) => r.index));
      const submitted = (body as { events: unknown[] }).events.length;
      const positions: number[] = [];
      for (let i = 0; i < submitted; i++) if (!invalid.has(i)) positions.push(i);

      // Never older than raw retention (partitions further back are dropped).
      const keepDays = Math.min(ACCEPT_BACK_DAYS, appRecord?.rawRetentionDays ?? ACCEPT_BACK_DAYS);
      const oldest = now - (keepDays - 1) * 86_400_000;
      // Events written to gauges must also fit the gauge table's shorter window, or the insert would fail the batch.
      const gaugeDays = Math.min(keepDays, RETENTION_DAYS.gauges);
      const oldestGauge = now - (gaugeDays - 1) * 86_400_000;
      const items: IngestItem[] = [];
      parsed.events.forEach((event, i) => {
        const index = positions[i]!;
        const ts = event.ts + shift;
        const gaugeType =
          event.type === 'gauge_window' || event.type === 'invalid_request_warning' || event.type === 'app_info';
        if (ts < (gaugeType ? oldestGauge : oldest)) rejected.push({ index, reason: 'too_old' });
        else if (ts > now + MAX_FUTURE_MS) rejected.push({ index, reason: 'in_future' });
        else items.push({ index, event: shift === 0 ? event : { ...event, ts } });
      });

      const hashPeriods = new Set<string>();
      for (const { event } of items) {
        const user = (event as { user?: unknown }).user;
        const period = typeof user === 'string' ? parseUserHash(user)?.period : undefined;
        if (period) hashPeriods.add(period);
      }
      const periods = await appState.livePeriods(auth.appId, hashPeriods);
      let audit: Audit | undefined;
      if (envelope.mode === 'audit' && deps.config.auditKey) {
        const days = await appState.auditRetentionDays(auth.appId);
        const auditDays = Math.min(90, Math.max(1, days ?? 30));
        // Audit rows only within audit retention (older partitions don't exist).
        audit = { cipher: auditCipher(deps.config.auditKey), oldestMs: now - (auditDays - 1) * 86_400_000 };
      }
      const context: IngestContext = {
        appId: auth.appId,
        env: envelope.app.env,
        release: envelope.app.release,
        instance: envelope.source.instance,
        shards: envelope.source.shards,
        sdkVersion: `${envelope.sdk.name}@${envelope.sdk.version}`.slice(0, 96),
        livePeriods: periods,
        now: new Date(now),
        mirror: deps.analytics !== undefined,
      };
      const sealed = items.map((item) => sealActor(item, audit));
      let result: WriteResult;
      try {
        result = await deps.store.ingest.write(context, sealed);
      } catch (error) {
        const code = deps.store.refusedInput(error);
        if (code === undefined) throw error;
        req.log.warn({ code }, 'a value in the batch was refused by the database; writing it event by event');
        result = await deps.store.ingest.writeEach(context, sealed);
      }
      // Once the store has the batch: queue accepted rows for ClickHouse and the sink (never blocks or fails ingest).
      if (result.mirror) deps.analytics?.mirror(result.mirror);
      if (deps.sink) {
        const refused = new Set(result.rejected.map((r) => r.index));
        deps.sink.push(
          { appId: auth.appId, env: envelope.app.env, release: envelope.app.release },
          items.filter((i) => !refused.has(i.index)).map((i) => i.event),
        );
      }
      // Live tiles count by when things happened, so backfilled batches never look live, and only what this batch
      // stored, so a retried one is not counted twice.
      for (const { event } of items) {
        if (event.type !== 'interaction' && event.type !== 'message_command') continue;
        if (event.ts < now - 15 * 60_000 || !result.stored.has(event.id.toLowerCase())) continue;
        deps.live.bump(auth.appId, event.ts, event.weight, event.outcome === 'ok' ? 0 : event.weight);
      }
      const allRejected = [...rejected, ...result.rejected].sort((a, b) => a.index - b.index);
      if (allRejected.length > 0) {
        const reasons: Record<string, number> = {};
        for (const { reason } of allRejected) reasons[reason] = (reasons[reason] ?? 0) + 1;
        req.log.warn({ instance: envelope.source.instance.slice(0, 96), reasons }, 'events rejected');
      }
      return {
        status: 202,
        body: { accepted: result.accepted, duplicates: result.duplicates, rejected: allRejected },
      };
    } finally {
      inFlight--;
    }
  };
}
