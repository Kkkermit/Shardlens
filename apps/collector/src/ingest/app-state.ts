import type { AppRecord, Store } from '../storage/store.js';

/** How long what ingest knows about an app is used before it is read again. */
const TTL_MS = 30_000;
/** A batch hashed with a salt period missing here reads the salts again, at most this often per app. */
const MISS_REFRESH_MS = 5_000;

interface Entry {
  app?: { value: AppRecord | undefined; at: number };
  periods?: { value: Set<string>; at: number; missAt: number };
  auditDays?: { value: number | undefined; at: number };
}

/**
 * What ingest needs to know about an app for every batch (its settings, the salt periods still alive, how long audit
 * rows are kept), read from the store at most every 30 seconds instead of on every batch. This collector forgets an
 * app as soon as it changes the app's settings itself (`forget`); other processes of a bot see a change within 30
 * seconds, well inside the hour an SDK takes to pick new settings up from `/v1/config`. Audit mode is the exception:
 * ingest reads it afresh for each audit batch, so turning it off stops storing who ran what at once.
 */
export class AppStateCache {
  readonly #store: Store;
  readonly #entries = new Map<string, Entry>();

  constructor(store: Store) {
    this.#store = store;
  }

  #entry(appId: string): Entry {
    let entry = this.#entries.get(appId);
    if (!entry) {
      // One entry per app this collector receives batches for: a handful at most, but never unbounded.
      if (this.#entries.size >= 1_000) this.#entries.clear();
      entry = {};
      this.#entries.set(appId, entry);
    }
    return entry;
  }

  /** `fresh` reads the store whatever is cached, and caches what it read. */
  async app(appId: string, opts: { fresh?: boolean } = {}): Promise<AppRecord | undefined> {
    const entry = this.#entry(appId);
    if (!opts.fresh && entry.app && Date.now() - entry.app.at < TTL_MS) return entry.app.value;
    const value = await this.#store.apps.get(appId);
    entry.app = { value, at: Date.now() };
    return value;
  }

  /**
   * The app's salt periods still alive, read again when the batch names one not known here: a new period's salt is
   * handed to SDKs as soon as it is made, possibly by another process.
   */
  async livePeriods(appId: string, needed: Iterable<string>): Promise<Set<string>> {
    const entry = this.#entry(appId);
    const now = Date.now();
    const cached = entry.periods;
    let missAt = Number.NEGATIVE_INFINITY;
    if (cached && now - cached.at < TTL_MS) {
      if ([...needed].every((period) => cached.value.has(period))) return cached.value;
      // A period read again moments ago and still missing is unknown: hashes made with it are refused.
      if (now - cached.missAt < MISS_REFRESH_MS) return cached.value;
      missAt = now;
    }
    const value = await this.#store.salts.livePeriods(appId, new Date(now));
    entry.periods = { value, at: now, missAt };
    return value;
  }

  async auditRetentionDays(appId: string): Promise<number | undefined> {
    const entry = this.#entry(appId);
    if (entry.auditDays && Date.now() - entry.auditDays.at < TTL_MS) return entry.auditDays.value;
    const value = await this.#store.settings.get(appId, 'audit_retention_days');
    entry.auditDays = { value, at: Date.now() };
    return value;
  }

  /** After this collector changed the app's settings. */
  forget(appId: string): void {
    this.#entries.delete(appId);
  }
}
