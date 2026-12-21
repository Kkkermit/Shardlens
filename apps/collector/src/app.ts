import type { FastifyInstance } from 'fastify';
import { prepareCollector } from './bootstrap.js';
import type { Config } from './env.js';
import type { SignInLinks } from './security/sign-in-links.js';
import { buildServer } from './server.js';
import type { Store } from './storage/store.js';

interface RunningCollector {
  readonly server: FastifyInstance;
  /** The address the server listens on, for example `http://127.0.0.1:8080`. */
  readonly address: string;
  /** Stops the HTTP server, background jobs and live updates. Does not close the database. */
  stop(): Promise<void>;
}

/**
 * The collector with its HTTP server, after migrations: the standalone collector, embedded mode, and the in-bot
 * MongoDB runner when it serves the dashboard. Prepares it (`prepareCollector`), then starts the HTTP server and the
 * jobs. `migrationsApplied` (what this start changed in the database) goes into the start-up log line.
 */
export async function startCollector(
  config: Config,
  store: Store,
  migrationsApplied: readonly string[],
  opts: {
    signInLinks?: SignInLinks | undefined;
    /** Stores more keys, such as those generated for the app on MongoDB. */
    seedKeys?: (() => Promise<void>) | undefined;
  } = {},
): Promise<RunningCollector> {
  const prepared = await prepareCollector(config, store, { seedKeys: opts.seedKeys });
  let server: FastifyInstance | undefined;
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= (async () => {
      await server?.close().catch(() => undefined);
      await prepared.stop();
    })();
    return stopped;
  };

  try {
    const app = await buildServer({ ...prepared.deps, signInLinks: opts.signInLinks });
    server = app;
    await prepared.start(app.log);
    const address = await app.listen({ port: config.port, host: config.host });
    prepared.logStarted(app.log, migrationsApplied);
    return { server: app, address, stop };
  } catch (error) {
    // Embedded mode keeps the bot's process running after a failed start (a port in use, say), so nothing started
    // here may keep running against a database that is about to be closed.
    await stop();
    throw error;
  }
}
