import { execFile } from 'node:child_process';
import { rmSync } from 'node:fs';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mongoStore } from './harness.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// Inside the package, so the bundle finds its dependencies as the published one does.
const OUT = join(ROOT, 'node_modules/.cache/shardlens-modules-test');
const APP_ID = '1234567890123456789';

/** Packages a bot that serves no dashboard must never load: the HTTP server, and the other stores' drivers. */
const SERVER_ONLY =
  /^(fastify|@fastify\/|pino|avvio|find-my-way|light-my-request|pg|pg-|mysql2|@clickhouse\/|@electric-sql\/)/;
/** Modules that belong to the HTTP server, or to PostgreSQL. */
const SERVER_MODULES = /src\/(app|server|openapi|db|migrate)\.ts$|src\/routes\/|src\/storage\/postgres\//;

interface Chunk {
  imports: string[];
  moduleIds: string[];
}

/** Starts the bundle's in-bot collector in a child process, and says which packages and chunks it loaded. */
const CHILD = `
import { registerHooks } from 'node:module';
const loaded = new Set();
registerHooks({
  load(url, context, next) {
    const m = /node_modules\\/(?:\\.pnpm\\/[^/]+\\/node_modules\\/)?((?:@[^/]+\\/)?[^/]+)/.exec(url);
    if (m) loaded.add(m[1]);
    else if (url.includes('/shardlens-modules-test/')) loaded.add('chunk:' + url.split('/shardlens-modules-test/')[1]);
    return next(url, context);
  },
});
const { startMongoCollector } = await import(process.env.ENTRY);
const collector = await startMongoCollector({ uri: process.env.MONGO_URL, appId: '${APP_ID}', logLevel: 'silent', ...JSON.parse(process.env.OPTIONS) });
const config = await collector.fetch('http://localhost/v1/config');
const batch = await collector.fetch('http://localhost/v1/ingest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
await collector.close();
console.log(JSON.stringify({ loaded: [...loaded], dashboardUrl: collector.dashboardUrl ?? null, config: config.status, batch: batch.status }));
process.exit(0);
`;

interface ChildReport {
  loaded: string[];
  dashboardUrl: string | null;
  config: number;
  batch: number;
}

describe('a bot that serves no dashboard', () => {
  let backing: Awaited<ReturnType<typeof mongoStore>>;
  const chunks = new Map<string, Chunk>();

  const run = async (options: object): Promise<ChildReport> => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', CHILD], {
      cwd: ROOT,
      env: {
        ...process.env,
        ENTRY: new URL(`file://${join(OUT, 'mongodb.js')}`).href,
        MONGO_URL: backing.databaseUrl,
        OPTIONS: JSON.stringify(options),
      },
    });
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as ChildReport;
  };

  beforeAll(async () => {
    backing = await mongoStore();
    // The bundle as published, built from the source under test.
    await build({
      config: true,
      cwd: ROOT,
      outDir: OUT,
      dts: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'record-chunks',
          generateBundle(_options, bundle) {
            for (const [file, out] of Object.entries(bundle)) {
              if (out.type === 'chunk') chunks.set(file, { imports: out.imports, moduleIds: out.moduleIds });
            }
          },
        },
      ],
    });
  });

  afterAll(async () => {
    rmSync(OUT, { recursive: true, force: true });
    await backing?.close();
  });

  it('imports neither the HTTP server nor PostgreSQL before any of its code runs', () => {
    const reached = new Set<string>();
    const packages = new Set<string>();
    const visit = (file: string) => {
      if (reached.has(file)) return;
      reached.add(file);
      for (const imported of chunks.get(file)?.imports ?? []) {
        if (chunks.has(imported)) visit(imported);
        else packages.add(imported);
      }
    };
    visit('mongodb.js');
    expect(reached.size).toBeGreaterThan(1);
    expect([...packages].filter((name) => SERVER_ONLY.test(name))).toEqual([]);
    const modules = [...reached].flatMap((file) => chunks.get(file)?.moduleIds ?? []);
    expect(modules.some((id) => id.endsWith('src/sdk-api/fetch.ts'))).toBe(true);
    expect(modules.filter((id) => SERVER_MODULES.test(id))).toEqual([]);
  });

  it('loads neither while it runs and answers the SDK', async () => {
    const report = await run({});
    expect(report).toMatchObject({ dashboardUrl: null, config: 200, batch: 400 });
    expect(report.loaded).toContain('mongodb');
    expect(report.loaded.filter((name) => SERVER_ONLY.test(name))).toEqual([]);
  });

  it('loads neither when another process serves the dashboard on its port', async () => {
    const holder: Server = createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = holder.address() as AddressInfo;
      const report = await run({ dashboard: { port } });
      expect(report).toMatchObject({ dashboardUrl: null, config: 200 });
      expect(report.loaded.filter((name) => SERVER_ONLY.test(name))).toEqual([]);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it('loads the HTTP server when it serves the dashboard, and still not PostgreSQL', async () => {
    const report = await run({ dashboard: { port: 0 } });
    expect(report.dashboardUrl).toMatch(/^http:\/\/localhost:\d+$/);
    expect(report).toMatchObject({ config: 200, batch: 400 });
    expect(report.loaded).toContain('fastify');
    expect(report.loaded.filter((name) => /^(pg|pg-|mysql2|@clickhouse\/)/.test(name))).toEqual([]);
  });
});
