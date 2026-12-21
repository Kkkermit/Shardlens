import { type Config, dashboardUrl } from './env.js';
import { type Jobs, startJobs } from './jobs/scheduler.js';
import { LiveHub } from './live.js';
import type { Log } from './log.js';
import { KeyStore, seedKey } from './security/auth.js';
import type { Deps } from './server.js';
import type { ClickHouseStore } from './storage/clickhouse.js';
import { activeSalts } from './storage/salts.js';
import { createSink, SinkMirror } from './storage/sink.js';
import type { Store } from './storage/store.js';

/**
 * Set-ups that start but can't be used: no key for the bot, or no way into the dashboard. Keys made in the dashboard
 * count, so a collector whose keys were created there and later removed from the environment is fine.
 */
export async function signInProblems(store: Store, config: Config): Promise<string[]> {
  const scopes = new Set(await store.keys.activeScopes(config.appId));
  const problems: string[] = [];
  if (!scopes.has('ingest')) {
    problems.push(
      'No ingest key: the bot cannot send events. Set SHARDLENS_INGEST_KEY (npx shardlens keys makes one).',
    );
  }
  if (!config.dashboard) {
    // Keys are created in the dashboard's Settings, so with it off only the environment can provide one.
    if (!scopes.has('read') && !scopes.has('activity')) {
      problems.push(
        'No read key, and the dashboard is off: nothing can read the numbers. Set SHARDLENS_READ_KEY (npx shardlens keys --scope read makes one).',
      );
    }
    return problems;
  }
  if (!scopes.has('read') && !config.discord) {
    problems.push(
      'No way to open the dashboard: set SHARDLENS_READ_KEY, or DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET for Discord sign-in.',
    );
  } else if (!scopes.has('read') && config.extraAdmins.length === 0) {
    if (!(await store.apps.hasReported(config.appId))) {
      problems.push(
        'Discord sign-in works once the bot has reported its owner and team. Until then, set SHARDLENS_READ_KEY or add your Discord user ID to SHARDLENS_EXTRA_ADMINS.',
      );
    }
  }
  return problems;
}

/** A collector made ready by `prepareCollector`, with or without an HTTP server in front. */
interface PreparedCollector {
  /** What the routes run on, or the SDK's routes alone (`sdk-api/fetch.ts`). */
  readonly deps: Deps;
  /** Starts the sink, the ClickHouse mirror and the background jobs, logging to `log`. */
  start(log: Log): Promise<void>;
  /** The start-up log line, once the collector takes requests. */
  logStarted(log: Log, migrationsApplied: readonly string[]): void;
  /** Stops what it started, and live updates. Does not close the database. */
  stop(): Promise<void>;
}

/**
 * What every collector does after migrations, whether or not it serves HTTP: registers the app, makes sure partitions
 * or indexes exist, stores its configured keys (and `seedKeys`'s), applies the settings its configuration sets, makes
 * sure salts exist, and starts live updates. The standalone collector, embedded mode and the in-bot MongoDB runner all
 * start this way (ADR 0025).
 */
export async function prepareCollector(
  config: Config,
  store: Store,
  opts: {
    /** Stores more keys, such as those generated for the app on MongoDB. */
    seedKeys?: (() => Promise<void>) | undefined;
  } = {},
): Promise<PreparedCollector> {
  await store.apps.register(config.appId);
  // Before any key: on MongoDB only the unique index on a key's hash stops processes that start together from
  // storing the same key twice, and the index can't be built over the copies afterwards.
  await store.prepare();
  if (config.ingestKey) await seedKey(store, config.appId, config.ingestKey, 'SHARDLENS_INGEST_KEY');
  if (config.readKey) await seedKey(store, config.appId, config.readKey, 'SHARDLENS_READ_KEY');
  if (config.activityKey) await seedKey(store, config.appId, config.activityKey, 'SHARDLENS_ACTIVITY_KEY');
  await opts.seedKeys?.();
  const fromEnvironment: string[] = [];
  if (config.mode && (await store.apps.setMode(config.appId, config.mode))) fromEnvironment.push('mode');
  if (
    config.rawRetentionDays !== undefined &&
    (await store.apps.setRawRetentionDays(config.appId, config.rawRetentionDays))
  ) {
    fromEnvironment.push('rawRetentionDays');
  }
  if (fromEnvironment.length > 0) {
    await store.adminAudit.record(config.appId, null, 'settings_update', {
      fields: fromEnvironment,
      by: 'environment',
    });
  }
  const appRow = await store.apps.get(config.appId);
  await activeSalts(store, config.appId, appRow?.saltPeriod ?? 'month');

  const live = new LiveHub(store.live.channel());
  const liveShared = await live.start();
  // Loaded only when configured: embedded mode and most installs never need the ClickHouse client.
  const analytics: ClickHouseStore | undefined = config.clickhouseUrl
    ? new (await import('./storage/clickhouse.js')).ClickHouseStore(config.clickhouseUrl)
    : undefined;
  let sink: SinkMirror | undefined;
  let jobs: Jobs | undefined;
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      await jobs?.stop();
      await live.stop();
      await analytics?.stop().catch(() => undefined);
      await sink?.stop().catch(() => undefined);
    })();
    return stopped;
  };

  try {
    const sinkTo = config.sink?.to;
    if (sinkTo !== undefined) {
      sink = new SinkMirror(
        typeof sinkTo === 'string' ? await createSink(sinkTo, config.sink?.table) : sinkTo,
        config.sink,
      );
    }
  } catch (error) {
    // As in startCollector: after a failed start nothing may keep running against a database about to be closed.
    await stop();
    throw error;
  }

  return {
    deps: { config, store, keys: new KeyStore(store), live, analytics, sink },
    async start(log) {
      sink?.start((message) => log.warn({ component: 'sink' }, message));
      if (analytics) {
        await analytics.migrate();
        analytics.start((message) => log.warn({ component: 'clickhouse' }, message));
      }
      for (const problem of await signInProblems(store, config)) log.warn({}, problem);
      if (config.demo) {
        log.warn({}, 'Demo mode: anyone can view this dashboard without signing in. Use it only with demo data.');
      }
      live.onWarning((message) => log.warn({ component: 'live' }, message));
      if (!liveShared) {
        log.warn(
          {},
          'Live tiles are not shared between collector instances yet: the database did not answer. Retrying.',
        );
      }
      jobs = startJobs(store, log, { settingsKey: config.settingsKey, dashboardUrl: dashboardUrl(config) });
    },
    logStarted(log, migrationsApplied) {
      log.info(
        {
          appId: config.appId,
          discordLogin: config.discord !== undefined,
          webhookEvents: config.discordPublicKey !== undefined,
          auditKey: config.auditKey !== undefined,
          mode: appRow?.mode,
          modeFrom: config.mode ? 'environment' : 'settings',
          rawRetentionDays: appRow?.rawRetentionDays,
          rawRetentionDaysFrom: config.rawRetentionDays === undefined ? 'settings' : 'environment',
          dashboard: config.dashboard,
          clickhouse: analytics !== undefined,
          sink: sink?.name ?? false,
          demo: config.demo,
          migrationsApplied,
        },
        'Shardlens collector started',
      );
    },
    stop,
  };
}
