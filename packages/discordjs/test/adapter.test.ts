import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  type Client,
  DiscordAPIError,
  Events,
  Guild,
  RESTEvents,
} from 'discord.js';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShardlens, normaliseRoute, type Shardlens, type ShardlensOptions } from '../src/index.js';
import { capturedValues } from '../src/run-details.js';
import {
  APP_ID,
  AVATAR,
  BOT_TOKEN,
  CHANNEL_ID,
  contractViolations,
  currentMonth,
  fakeCollector,
  flushed,
  GUILD_ID,
  makeDiscordClient,
  rawButton,
  rawGuild,
  rawSlashCommand,
  settle,
  snowflake,
  USER_ID,
  undiciLikeResponse,
} from './helpers.js';

const lenses: Shardlens[] = [];
const clients: Client[] = [];

function setup(
  reply: Parameters<typeof makeDiscordClient>[0] = () => new Response(null, { status: 204 }),
  options: Partial<ShardlensOptions> = {},
  collectorMode: 'privacy' | 'audit' = 'privacy',
) {
  const collector = fakeCollector(collectorMode);
  const { client, calls } = makeDiscordClient(reply);
  const lens = createShardlens(client, {
    endpoint: 'https://collector.test',
    apiKey: 'slk_ingest_test',
    fetch: collector.fetch,
    flushIntervalMs: 60_000,
    logger: { warn: () => undefined },
    ...options,
  });
  lenses.push(lens);
  clients.push(client);
  return { collector, client, calls, lens };
}

/** A REST response as @discordjs/rest announces it, without a request behind it. */
function respond(client: Client, route = '/route', status = 200) {
  client.rest.emit(
    RESTEvents.Response,
    { method: 'GET', route, path: route, options: { headers: {} }, data: {}, retries: 0 } as never,
    { status, headers: new Headers() } as never,
  );
}

interface SentWindow {
  ts: number;
  windowMs: number;
  rows: { route: string; count: number }[];
}

/** The REST windows the collector received. */
function restWindows(collector: ReturnType<typeof fakeCollector>): SentWindow[] {
  return collector.events('rest_window') as unknown as SentWindow[];
}

/** Everything queued reaches the collector, even when a timer started a flush that is still on its way. */
async function sendQueued(lens: Shardlens): Promise<void> {
  await lens.client.flush();
  await lens.client.flush();
}

function slash(client: Client, overrides: Record<string, unknown> = {}) {
  return Reflect.construct(ChatInputCommandInteraction, [
    client,
    rawSlashCommand(overrides),
  ]) as ChatInputCommandInteraction;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(lenses.splice(0).map((l) => l.shutdown({ timeoutMs: 10 })));
  for (const c of clients.splice(0)) c.removeAllListeners();
  // Contract: everything the adapter sent must pass the collector's schema validation.
  expect(contractViolations.splice(0)).toEqual([]);
});

describe('exporters', () => {
  it('runs with exporters only: no collector, no hashing wait, no user in what exporters see', async () => {
    const seen: Record<string, unknown>[] = [];
    const { client, calls } = makeDiscordClient(() => new Response(null, { status: 204 }));
    const fetchSpy = vi.fn();
    const lens = createShardlens(client, {
      exporters: [{ name: 'test', observe: (e) => void seen.push(e as unknown as Record<string, unknown>) }],
      fetch: fetchSpy as unknown as typeof fetch,
      logger: { warn: () => undefined },
    });
    lenses.push(lens);
    clients.push(client);
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'Ticket opened' });
    await settle();
    const event = seen.find((e) => e.type === 'interaction');
    expect(event).toMatchObject({ kind: 'chat_input', command: 'ticket', outcome: 'ok', user: '' });
    expect(JSON.stringify(seen)).not.toContain(USER_ID);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(calls.length).toBeGreaterThan(0); // the reply itself still went to Discord
    expect(lens.stats().queueDepth).toBe(0);
  });
});

describe('options', () => {
  it('starts, with a warning, whatever the options hold, and never throws into the bot', async () => {
    const { client } = makeDiscordClient(() => new Response(null, { status: 204 }));
    clients.push(client);
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };
    const variants = [
      undefined,
      { disable: 5, optedOut: 5, logger },
      { spool: 42, environment: 1, logger },
      { exporters: { name: 'single', observe: () => undefined }, logger },
    ];
    for (const options of variants) {
      const lens = createShardlens(client, options as unknown as ShardlensOptions);
      lenses.push(lens);
      expect(() => lens.track('still_works')).not.toThrow();
    }
    expect(warnings.some((w) => w.includes('disable must be a list'))).toBe(true);
    expect(warnings.some((w) => w.includes('spool must be'))).toBe(true);
  });

  it('runs a wrapped handler even when its first argument throws on every read', async () => {
    const { lens } = setup();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('no reads');
        },
      },
    );
    await expect(lens.wrap(async () => 'ran')(hostile as never)).resolves.toBe('ran');
  });

  it('accepts opted-out IDs as BigInts, as database clients return them', async () => {
    const { collector, client, lens } = setup(undefined, { optedOut: [BigInt(USER_ID)] });
    await settle();
    expect(lens.isOptedOut(USER_ID)).toBe(true);
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'hi' });
    await flushed(lens);
    expect(collector.events('interaction')).toHaveLength(0);
  });

  it('waits for a slow member-count refresh instead of piling up requests', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let calls = 0;
    let release: (() => void) | undefined;
    const { client } = setup(
      (url) => {
        if (!url.includes('with_counts')) return new Response(null, { status: 204 });
        calls++;
        return new Promise<Response>((resolve) => {
          release = () => resolve(Response.json({ ...rawGuild(), approximate_member_count: 5 }));
        });
      },
      { refreshGuildCounts: true },
    );
    Object.assign(client, { isReady: () => true });
    client.guilds.cache.set(GUILD_ID, Reflect.construct(Guild, [client, rawGuild()]) as Guild);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toBe(1);
    release?.();
  });

  it('sends the refreshed member count with every later profile of a server', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { client, collector, lens } = setup(
      (url) => Response.json({ ...rawGuild(), ...(url.includes('with_counts') && { approximate_member_count: 1234 }) }),
      { refreshGuildCounts: true, flushIntervalMs: 10_000 },
    );
    client.guilds.cache.set(GUILD_ID, Reflect.construct(Guild, [client, rawGuild()]) as Guild);
    Object.assign(client, { isReady: () => true });
    client.emit(Events.ClientReady, client as Client<true>);
    // The refresh at 2 seconds, then the start-up profile at 10.
    await vi.advanceTimersByTimeAsync(10_000);
    const guild = client.guilds.cache.get(GUILD_ID) as Guild;
    client.emit(Events.GuildUpdate, guild, guild);
    await lens.flush();
    const counts = collector.events('guild_update').map((e) => (e.info as { memberCount: number }).memberCount);
    expect(counts).toEqual([1234, 1234, 1234]);
  });

  it('sends gauges as often as gaugeIntervalMs says, from 10 seconds to an hour', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const gaugesEvery = (options: Partial<ShardlensOptions>) => {
      const gauges: unknown[] = [];
      setup(undefined, {
        ...options,
        exporters: [{ name: 'test', observe: (e) => void (e.type === 'gauge_window' && gauges.push(e)) }],
      });
      return gauges;
    };
    // The longest first, so the lenses made after it don't run their timers for an hour.
    for (const [given, expected] of [
      [10 * 60 * 60_000, 60 * 60_000],
      [60_000, 60_000],
      [1_000, 10_000],
      [Number.NaN, 30_000],
      ['60000', 30_000],
      [undefined, 30_000],
    ] as const) {
      const gauges = gaugesEvery({ gaugeIntervalMs: given as unknown as number });
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(gauges, String(given)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(gauges, String(given)).toHaveLength(1);
    }
    const off = gaugesEvery({ gaugeIntervalMs: 10_000, disable: ['process'] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(off).toHaveLength(0);
  });

  it('sends shard pings at least once a minute, apart from the other gauges when they are further apart', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const sent = (gaugeIntervalMs: number) => {
      const windows: string[][] = [];
      const { client } = setup(undefined, {
        gaugeIntervalMs,
        exporters: [
          {
            name: 'test',
            observe: (e) => {
              const gauges = (e as unknown as { gauges?: { name: string }[] }).gauges;
              if (e.type === 'gauge_window' && gauges) windows.push(gauges.map((g) => g.name));
            },
          },
        ],
      });
      // Where each major keeps a shard's ping: `ws.shards` in discord.js 14, `pings` in 15.
      const shards = (client.ws as unknown as { shards?: Map<number, unknown> }).shards;
      if (shards) shards.set(0, { id: 0, ping: 42 });
      else Object.defineProperty(client, 'pings', { value: new Map([[0, 42]]), configurable: true });
      return windows;
    };
    const apart = sent(10 * 60_000);
    const together = sent(60_000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    const pingsOnly = apart.filter((names) => names.every((name) => name === 'shard.ping_ms'));
    const others = apart.filter((names) => names.includes('memory.rss_bytes'));
    expect(pingsOnly).toHaveLength(10);
    expect(others).toHaveLength(1);
    expect(others[0]).not.toContain('shard.ping_ms');

    expect(together).toHaveLength(10);
    for (const names of together) expect(names).toEqual(expect.arrayContaining(['shard.ping_ms', 'memory.rss_bytes']));
  });

  it('never keeps the process running for its own timers', () => {
    const { client } = makeDiscordClient(() => new Response(null, { status: 204 }));
    clients.push(client);
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const lens = createShardlens(client, {
      endpoint: 'https://collector.test',
      apiKey: 'slk_ingest_test',
      fetch: fakeCollector().fetch,
      logger: { warn: () => undefined },
    });
    lenses.push(lens);
    const timers = [...timeouts.mock.results, ...intervals.mock.results].map((r) => r.value as NodeJS.Timeout);
    timeouts.mockRestore();
    intervals.mockRestore();
    expect(timers.length).toBeGreaterThan(1);
    for (const timer of timers) expect(timer.hasRef()).toBe(false);
  });

  it('never runs a timer faster than 250 ms when numeric options are not numbers', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const { collector, lens } = setup(undefined, {
      flushIntervalMs: Number.NaN,
      maxQueueSize: Number.NaN,
      maxBatchSize: Number.NaN,
    });
    const delays = intervals.mock.calls.map(([, ms]) => ms);
    intervals.mockRestore();
    expect(delays.length).toBeGreaterThan(0);
    for (const ms of delays) expect(ms).toBeGreaterThanOrEqual(250);
    await settle();
    lens.track('still_works');
    await lens.flush();
    expect(collector.events('custom')).toHaveLength(1);
  });
});

describe('interactions', () => {
  it('sends an interaction answered just before shutdown', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'bye' });
    await lens.shutdown({ timeoutMs: 1_000 });
    expect(collector.events('interaction')).toHaveLength(1);
  });

  it('records a slash command with its first-response latency on one row, hashing the user', async () => {
    const { collector, client, lens } = setup(undefined, { captureOptionValues: ['category'] });
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'Ticket opened' });
    await flushed(lens);

    const [event] = collector.events('interaction');
    expect(event).toMatchObject({
      kind: 'chat_input',
      command: 'ticket',
      sub: 'open',
      options: ['category', 'reason'],
      optionValues: { category: 'billing' },
      commandScope: 'global',
      context: 0,
      install: 'guild',
      guild: GUILD_ID,
      locale: 'en-GB',
      guildLocale: 'en-US',
      memberTier: 'admin',
      premium: false,
      outcome: 'ok',
      responseType: 4,
      deferred: false,
      ephemeral: false,
    });
    expect(event?.ackMs).toEqual(expect.any(Number));
    expect(event?.user).toMatch(new RegExp(`^h1:${currentMonth()}:[0-9a-f]{32}$`));
    // Nothing identifying or secret leaves the process.
    const raw = collector.raw();
    for (const secret of [USER_ID, interaction.token, BOT_TOKEN, 'tester', 'my card 4111', CHANNEL_ID]) {
      expect(raw).not.toContain(secret);
    }
  });

  it('never records user, channel, role or attachment options, nor a value holding a Discord ID', async () => {
    const allow = ['target', 'room', 'note', 'big', 'reason', 'emoji'];
    const { collector, client, lens } = setup(undefined, { captureOptionValues: allow });
    await settle();
    const interaction = slash(client, {
      data: {
        id: '445566778899001122',
        name: 'mod',
        type: 1,
        options: [
          { type: 6, name: 'target', value: '998877665544332211' },
          { type: 7, name: 'room', value: CHANNEL_ID },
          { type: 3, name: 'note', value: 'see 998877665544332211 for details' },
          { type: 4, name: 'big', value: 1e17 },
          { type: 3, name: 'reason', value: 'spam' },
          { type: 3, name: 'emoji', value: `${'x'.repeat(99)}😀` },
        ],
      },
    });
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'Done' });
    await flushed(lens);
    const [event] = collector.events('interaction');
    // Cut before the emoji rather than through it: half a character is text PostgreSQL refuses.
    expect(event?.optionValues).toEqual({ reason: 'spam', emoji: 'x'.repeat(99) });
    expect(collector.raw()).not.toContain('998877665544332211');
  });

  it('keeps the cost of a long option value small', () => {
    const value = `${'a'.repeat(5_990)}.b`;
    const started = performance.now();
    for (let i = 0; i < 20; i++) capturedValues([['reason', value, 3]], ['reason']);
    // Well under a millisecond each when the value is cut first, about 40 ms each when it isn't.
    expect(performance.now() - started).toBeLessThan(400);
  });

  it('records deferred and ephemeral first responses', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.deferReply({ flags: 64 });
    await flushed(lens);
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'ok', deferred: true, ephemeral: true });
  });

  it('does not touch the shared body of undici-style responses, so discord.js still sees the API error (ADR 0009)', async () => {
    const { collector, client, lens } = setup(() =>
      undiciLikeResponse(404, { message: 'Unknown interaction', code: 10062 }),
    );
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    const error = await interaction.reply({ content: 'too late' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DiscordAPIError);
    expect((error as DiscordAPIError).code).toBe(10062);
    await flushed(lens);
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'timeout', errorCode: 10062 });
  });

  it('reads the error code from genuine Response clones without stealing the bot’s copy', async () => {
    const { collector, client, lens } = setup(() =>
      Response.json({ message: 'Interaction has already been acknowledged.', code: 40060 }, { status: 400 }),
    );
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    const error = await interaction.reply({ content: 'twice' }).catch((e: unknown) => e);
    expect((error as DiscordAPIError).code).toBe(40060);
    await flushed(lens);
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'error', errorCode: 40060 });
  });

  it('attributes component clicks to the command that created the message, with IDs stripped', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const command = slash(client);
    client.emit(Events.InteractionCreate, command);
    await command.reply({ content: 'here is a button' });
    const button = Reflect.construct(ButtonInteraction, [client, rawButton(command.id)]) as ButtonInteraction;
    client.emit(Events.InteractionCreate, button);
    await button.deferUpdate();
    await flushed(lens);
    const click = collector.events('interaction').find((e) => e.kind === 'button');
    expect(click).toMatchObject({ customId: 'ticket:close:*', sourceCommand: 'ticket', componentType: 2 });
  });

  it('wrap() records handler time and errors, and re-throws for the bot’s own handling', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    const handler = lens.wrap(async (i: ChatInputCommandInteraction) => {
      await i.reply({ content: 'working on it' });
      throw new RangeError('boom');
    });
    client.emit(Events.InteractionCreate, interaction);
    await expect(handler(interaction)).rejects.toThrow('boom');
    await flushed(lens);
    const [event] = collector.events('interaction');
    expect(event).toMatchObject({ outcome: 'error', errorClass: 'RangeError' });
    expect(event?.handlerMs).toEqual(expect.any(Number));
    expect(collector.raw()).not.toContain('boom');
  });

  it('handlerStarted() and handlerFinished() record what wrap() would, for frameworks that run handlers', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const ok = slash(client);
    client.emit(Events.InteractionCreate, ok);
    lens.handlerStarted(ok);
    await ok.reply({ content: 'done' });
    await settle();
    expect(collector.events('interaction')).toHaveLength(0); // waits for the handler, as with wrap()
    lens.handlerFinished(ok, { durationMs: 1234.4 });

    const failed = slash(client, { id: snowflake(Date.now(), 11) });
    client.emit(Events.InteractionCreate, failed);
    lens.handlerStarted(failed);
    await failed.reply({ content: 'working' });
    lens.handlerFinished(failed, { error: new RangeError('secret detail') });
    lens.handlerFinished({ commandName: 'not an interaction' } as never, { durationMs: 5 });
    await flushed(lens);

    // By outcome, not by position: each event waits for its user hash, and hashes can finish in either order.
    const events = collector.events('interaction');
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.outcome === 'ok')).toMatchObject({ handlerMs: 1234 });
    const failedEvent = events.find((e) => e.outcome === 'error');
    expect(failedEvent).toMatchObject({ errorClass: 'RangeError' });
    expect(failedEvent?.handlerMs).toEqual(expect.any(Number)); // measured from handlerStarted()
    expect(collector.raw()).not.toContain('secret detail');
    expect(lens.stats().internalErrors).toEqual({});
  });

  it('counts a reply that came after the deadline as a missed deadline, even when the handler then throws', async () => {
    const { collector, client, lens } = setup(() =>
      undiciLikeResponse(404, { message: 'Unknown interaction', code: 10062 }),
    );
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    const handler = lens.wrap(async (i: ChatInputCommandInteraction) => {
      await i.reply({ content: 'too late' });
    });
    await expect(handler(interaction)).rejects.toBeInstanceOf(DiscordAPIError);
    await flushed(lens);
    expect(collector.events('interaction')[0]).toMatchObject({
      outcome: 'timeout',
      errorCode: 10062,
      errorClass: 'DiscordAPIError',
    });
  });

  it('records the ID of a modal a command opened, so shown and submitted can be compared', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.showModal({
      custom_id: 'feedback:998877665544332211',
      title: 'Feedback',
      components: [{ type: 1, components: [{ type: 4, custom_id: 'text', label: 'Text', style: 2 }] }],
    });
    await flushed(lens);
    expect(collector.events('interaction')[0]).toMatchObject({
      kind: 'chat_input',
      responseType: 9,
      customId: 'feedback:*',
    });
    expect(collector.raw()).not.toContain('998877665544332211');
  });

  it('does not record the interaction a user opted out with', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    lens.optOut(USER_ID);
    await interaction.reply({ content: 'done' });
    await flushed(lens);
    expect(collector.events('interaction')).toEqual([]);
  });

  it('wrap() works even when the bot’s listener runs before Shardlens sees the interaction', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    await lens.wrap(async (i: ChatInputCommandInteraction) => {
      await i.reply({ content: 'hi' });
    })(interaction);
    client.emit(Events.InteractionCreate, interaction); // late: must not create a second row
    await flushed(lens);
    expect(collector.events('interaction')).toHaveLength(1);
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'ok' });
  });

  it('keeps the error of a wrapped command inside a wrapped listener that catches it', async () => {
    const { collector, client, lens } = setup();
    await settle();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    const command = lens.wrap(async (_i: ChatInputCommandInteraction) => {
      throw new RangeError('inner');
    });
    // The listener logs the failure and never replies: the command's error is still the run's outcome.
    await lens.wrap(async (i: ChatInputCommandInteraction) => {
      try {
        await command(i);
      } catch {
        // logged by the bot
      }
    })(interaction);
    vi.advanceTimersByTime(10_001);
    vi.useRealTimers();
    await settle();
    await lens.flush();
    expect(collector.events('interaction')).toMatchObject([{ outcome: 'error', errorClass: 'RangeError' }]);
  });

  it('counts errors the bot throws on purpose as runs, not failures, and still re-throws them', async () => {
    class UserError extends Error {}
    const { collector, client, lens } = setup(undefined, { isExpectedError: (error) => error instanceof UserError });
    await settle();
    // Two IDs from the same millisecond would be one interaction.
    const expected = slash(client, { id: snowflake(Date.now(), 1) });
    const real = slash(client, { id: snowflake(Date.now(), 2) });
    for (const i of [expected, real]) client.emit(Events.InteractionCreate, i);
    const run = (error: Error) =>
      lens.wrap(async (i: ChatInputCommandInteraction) => {
        await i.reply({ content: 'explained' });
        throw error;
      });
    await expect(run(new UserError('bad prefix'))(expected)).rejects.toThrow('bad prefix');
    await expect(run(new TypeError('a bug'))(real)).rejects.toThrow('a bug');
    await flushed(lens);
    const rows = collector.events('interaction');
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.outcome === 'ok')).toHaveLength(1);
    expect(rows.find((r) => r.outcome === 'ok')?.errorClass).toBeUndefined();
    expect(rows.find((r) => r.outcome === 'error')).toMatchObject({ errorClass: 'TypeError' });
  });

  it('treats an error as a failure when isExpectedError itself throws, and counts that', async () => {
    const { collector, client, lens } = setup(undefined, {
      isExpectedError: () => {
        throw new Error('broken check');
      },
    });
    const failures: string[] = [];
    lens.on('error', (name) => failures.push(name));
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await expect(
      lens.wrap(async (i: ChatInputCommandInteraction) => {
        await i.reply({ content: 'x' });
        throw new RangeError('real');
      })(interaction),
    ).rejects.toThrow('real');
    await flushed(lens);
    expect(collector.events('interaction')).toMatchObject([{ outcome: 'error', errorClass: 'RangeError' }]);
    expect(failures).toContain('isExpectedError');
  });

  it('times the outermost of nested wrapped handlers, and sends one row when it ends', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    const command = lens.wrap(async (i: ChatInputCommandInteraction) => {
      await i.reply({ content: 'hi' });
    });
    await lens.wrap(async (i: ChatInputCommandInteraction) => {
      await command(i);
      await new Promise((r) => setTimeout(r, 30));
    })(interaction);
    await flushed(lens);
    const rows = collector.events('interaction');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'ok' });
    expect(rows[0]?.handlerMs).toBeGreaterThanOrEqual(25);
  });

  it('sends interactions with no response after 10 seconds as no_response', async () => {
    const { collector, client, lens } = setup();
    await settle();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    client.emit(Events.InteractionCreate, slash(client));
    vi.advanceTimersByTime(10_001);
    vi.useRealTimers();
    await settle();
    await lens.flush();
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'no_response' });
  });

  it("attributes a component's late failure to the command that created its message", async () => {
    const { collector, client, lens } = setup();
    await settle();
    const command = slash(client);
    client.emit(Events.InteractionCreate, command);
    await command.reply({ content: 'here is a button' });
    const button = Reflect.construct(ButtonInteraction, [client, rawButton(command.id)]) as ButtonInteraction;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    client.emit(Events.InteractionCreate, button);
    lens.handlerStarted(button);
    // The row goes after 10 seconds; the handler fails later still.
    vi.advanceTimersByTime(10_001);
    vi.useRealTimers();
    lens.handlerFinished(button, { error: new TypeError('late') });
    await settle();
    await lens.flush();
    expect(collector.events('interaction_error')).toMatchObject([{ command: 'ticket', errorClass: 'TypeError' }]);
  });

  it('drops opted-out users in-process', async () => {
    const { collector, client, lens } = setup();
    await settle();
    lens.optOut(USER_ID);
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'hi' });
    await flushed(lens);
    expect(collector.events('interaction')).toHaveLength(0);
  });

  it('sends who ran it only when both sides are in audit mode', async () => {
    const audit = setup(undefined, { mode: 'audit' }, 'audit');
    await settle();
    const i1 = slash(audit.client);
    audit.client.emit(Events.InteractionCreate, i1);
    await i1.reply({ content: 'hi' });
    await flushed(audit.lens);
    // An identified user is an ID, a username and an avatar: the display name the test user has is not sent.
    expect(audit.collector.events('interaction')[0]?.actor).toEqual({
      userId: USER_ID,
      username: 'tester',
      avatar: AVATAR,
    });

    const idsOnly = setup(undefined, { mode: 'audit', auditIncludeProfile: false }, 'audit');
    await settle();
    const i3 = slash(idsOnly.client);
    idsOnly.client.emit(Events.InteractionCreate, i3);
    await i3.reply({ content: 'hi' });
    await flushed(idsOnly.lens);
    expect(idsOnly.collector.events('interaction')[0]?.actor).toEqual({ userId: USER_ID });

    const halfway = setup(undefined, { mode: 'audit' }, 'privacy');
    await settle();
    const i2 = slash(halfway.client);
    halfway.client.emit(Events.InteractionCreate, i2);
    await i2.reply({ content: 'hi' });
    await flushed(halfway.lens);
    expect(halfway.collector.events('interaction')[0]).not.toHaveProperty('actor');
    expect(halfway.collector.raw()).not.toContain(USER_ID);
  });

  it('never throws into the bot, even for malformed interactions', async () => {
    const { client, lens } = setup();
    await settle();
    expect(() => client.emit(Events.InteractionCreate, {} as never)).not.toThrow();
    expect(() => client.emit(Events.InteractionCreate, null as never)).not.toThrow();
    expect(lens.stats().internalErrors.interactionCreate).toBe(2);
  });
});

describe('REST', () => {
  it('aggregates calls by bucketed route and status with latency, never storing paths or headers', async () => {
    const { collector, client, lens } = setup((url) =>
      url.includes('/messages') ? Response.json({ id: '1' }) : new Response(null, { status: 204 }),
    );
    await settle();
    await client.rest.post(`/channels/${CHANNEL_ID}/messages`, { body: { content: 'secret message text' } });
    await client.rest.post(`/channels/${CHANNEL_ID}/messages`, { body: { content: 'again' } });
    await lens.flush();
    const [window] = collector.events('rest_window') as unknown as {
      rows: { method: string; route: string; status: number; count: number; latency: number[] }[];
    }[];
    expect(window?.rows).toEqual([
      expect.objectContaining({ method: 'POST', route: '/channels/:id/messages', status: 200, count: 2 }),
    ]);
    expect(window?.rows[0]?.latency.reduce((a, b) => a + b, 0)).toBe(2);
    const raw = collector.raw();
    for (const secret of [CHANNEL_ID, BOT_TOKEN, 'secret message text', 'authorization']) {
      expect(raw.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });

  it('writes an encoded @ in a route plainly, so one route is not stored under two names', async () => {
    const { collector, client, lens } = setup(() => new Response(null, { status: 204 }));
    await settle();
    // discord-api-types encodes route parameters, so "@me" reaches the REST client as "%40me".
    await client.rest.patch(`/guilds/${GUILD_ID}/members/%40me`, { body: { nick: 'lens' } });
    await lens.flush();
    const [window] = collector.events('rest_window') as unknown as { rows: { route: string }[] }[];
    expect(window?.rows.map((row) => row.route)).toEqual(['/guilds/:id/members/@me']);
  });

  it('keeps only route words: codes, tokens, query strings and other values become placeholders', () => {
    expect(normaliseRoute('/invites/SecretInviteCode')).toBe('/invites/:code');
    expect(normaliseRoute('/invites/discord-developers')).toBe('/invites/:code');
    expect(normaliseRoute('/guilds/templates/hgM48av5Q69A')).toBe('/guilds/templates/:code');
    expect(normaliseRoute(`/guilds/${GUILD_ID}/templates/hgM48av5Q69A`)).toBe('/guilds/:id/templates/:code');
    expect(normaliseRoute('/guilds/:id/members/search?query=secret-search-text&limit=5')).toBe(
      '/guilds/:id/members/search',
    );
    expect(normaliseRoute(`/webhooks/${CHANNEL_ID}/some-webhook-token/messages/@original`)).toBe(
      '/webhooks/:id/:token/messages/@original',
    );
    expect(normaliseRoute('/interactions/:id/aW50ZXJhY3Rpb24/callback')).toBe('/interactions/:id/:token/callback');
    expect(normaliseRoute('/channels/:id/messages/:id/reactions/%F0%9F%91%8D/@me')).toBe(
      '/channels/:id/messages/:id/reactions/:param/@me',
    );
    expect(normaliseRoute('/oauth2/applications/@me')).toBe('/oauth2/applications/@me');
  });

  it('never lets a value through as a route segment (property)', () => {
    const value = fc.stringMatching(/^[A-Za-z0-9._~-]{1,40}$/).filter((v) => /[A-Z0-9._~]/.test(v));
    const prefix = fc.constantFrom('/invites', '/guilds/templates', '/channels/:id/messages', '/users/@me/x', '/route');
    fc.assert(
      fc.property(prefix, value, (base, v) => {
        expect(normaliseRoute(`${base}/${v}`).split('/')).not.toContain(v);
      }),
    );
  });

  it('counts 401, 403 and 429 toward the invalid-request budget, keeping shared 429s apart', async () => {
    let n = 0;
    const statuses = [403, 401];
    const { collector, client, lens } = setup(() => undiciLikeResponse(statuses[n++] ?? 403, { code: 50013 }));
    await settle();
    await client.rest.get(`/guilds/${GUILD_ID}`).catch(() => undefined);
    await client.rest.get(`/guilds/${GUILD_ID}`).catch(() => undefined);
    await lens.flush();
    const [window] = collector.events('rest_window');
    expect(window?.invalid).toEqual({ count401: 1, count403: 1, count429: 0, shared429: 0 });
  });

  it('records rate limits with a normalised route', async () => {
    const { collector, client, lens } = setup();
    await settle();
    client.rest.emit(RESTEvents.RateLimited, {
      global: false,
      scope: 'user',
      route: `/channels/${CHANNEL_ID}/messages`,
      method: 'post',
      limit: 5,
      retryAfter: 1200,
      sublimitTimeout: 0,
      timeToReset: 1200,
      hash: 'abc',
      majorParameter: CHANNEL_ID,
      url: `https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`,
    } as never);
    await lens.flush();
    expect(collector.events('rate_limit')[0]).toMatchObject({
      scope: 'user',
      route: '/channels/:id/messages',
      method: 'POST',
      retryAfter: 1200,
    });
    expect(collector.raw()).not.toContain(CHANNEL_ID);
  });

  it('records a global wait as global, as @discordjs/rest reports it with scope "user"', async () => {
    const { collector, client, lens } = setup();
    await settle();
    client.rest.emit(RESTEvents.RateLimited, {
      global: true,
      scope: 'user',
      route: '/channels/:id/messages',
      method: 'post',
      limit: 50,
      retryAfter: 900,
      sublimitTimeout: 0,
    } as never);
    await lens.flush();
    expect(collector.events('rate_limit')).toMatchObject([{ scope: 'global', global: true }]);
  });

  it('keeps a window within the wire limit of 2,000 rows when routes overflow', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const respond = (method: string, route: string, status: number) =>
      client.rest.emit(
        RESTEvents.Response,
        { method, route, path: route, options: { headers: {} }, data: {}, retries: 0 } as never,
        { status, headers: new Headers() } as never,
      );
    // Route words only: any other segment is a value, and values collapse into one route.
    const word = (n: number) => String.fromCharCode(...[...n.toString(26)].map((d) => 97 + Number.parseInt(d, 26)));
    for (let i = 0; i < 2_100; i++) respond('GET', `/route/${word(i)}`, 200);
    for (const method of ['POST', 'PATCH', 'DELETE']) respond(method, '/another', 404);
    await lens.flush();
    const [window] = collector.events('rest_window') as unknown as {
      rows: { method: string; route: string; count: number }[];
    }[];
    expect(window?.rows.length).toBeLessThanOrEqual(2_000);
    const overflow = window?.rows.filter((row) => row.route === '(other)').map((row) => row.method);
    expect(overflow?.sort()).toEqual(['DELETE', 'GET', 'PATCH', 'POST']);
    expect(window?.rows.reduce((n, row) => n + row.count, 0)).toBe(2_103);
  });

  it('sends REST calls to the collector once a minute, in a window that ends with its minute', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:30.000Z'));
    const { collector, client, lens } = setup(undefined, { flushIntervalMs: 5_000 });
    await lens.client.idle();
    respond(client);
    await vi.advanceTimersByTimeAsync(29_900); // 12:00:59.900, after five flush intervals
    respond(client);
    lens.track('meanwhile');
    await vi.advanceTimersByTimeAsync(200); // the next minute, before its timer: counted in the next window
    respond(client);
    await sendQueued(lens);
    expect(collector.events('custom')).toHaveLength(1);
    expect(restWindows(collector)).toEqual([]);

    await vi.advanceTimersByTimeAsync(200); // 12:01:00.300
    await sendQueued(lens);
    expect(restWindows(collector)).toEqual([
      expect.objectContaining({
        ts: Date.parse('2026-12-20T12:00:59.999Z'),
        windowMs: 30_000,
        rows: [expect.objectContaining({ route: '/route', count: 2 })],
      }),
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    await sendQueued(lens);
    // A quiet minute sends nothing.
    await vi.advanceTimersByTimeAsync(60_000);
    await sendQueued(lens);
    const windows = restWindows(collector);
    expect(windows).toHaveLength(2);
    expect(windows[1]).toMatchObject({
      ts: Date.parse('2026-12-20T12:01:59.999Z'),
      windowMs: 60_000,
      rows: [expect.objectContaining({ count: 1 })],
    });
    for (const w of windows) expect(Math.floor((w.ts - w.windowMs + 1) / 60_000)).toBe(Math.floor(w.ts / 60_000));
  });

  it('sends the calls counted so far on flush() and shutdown(), in a window for each minute they fall in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:50.000Z'));
    const { collector, client, lens } = setup();
    await settle();
    respond(client);
    vi.setSystemTime(new Date('2026-12-20T12:01:10.000Z'));
    respond(client);
    respond(client, '/other');
    await lens.flush();
    expect(restWindows(collector)).toEqual([
      expect.objectContaining({
        ts: Date.parse('2026-12-20T12:00:59.999Z'),
        windowMs: 10_000,
        rows: [expect.objectContaining({ route: '/route', count: 1 })],
      }),
      expect.objectContaining({
        ts: Date.parse('2026-12-20T12:01:10.000Z'),
        windowMs: 10_000,
        rows: [
          expect.objectContaining({ route: '/route', count: 1 }),
          expect.objectContaining({ route: '/other', count: 1 }),
        ],
      }),
    ]);

    vi.setSystemTime(new Date('2026-12-20T12:01:15.000Z'));
    respond(client);
    await lens.shutdown({ timeoutMs: 1_000 });
    expect(restWindows(collector)[2]).toMatchObject({ ts: Date.parse('2026-12-20T12:01:15.000Z'), windowMs: 5_000 });
  });

  it('gives exporters REST calls every flush interval and the collector each minute, counting each once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-20T12:00:00.000Z'));
    const seen: SentWindow[] = [];
    const { collector, client, lens } = setup(undefined, {
      flushIntervalMs: 5_000,
      exporters: [
        { name: 'test', observe: (e) => void (e.type === 'rest_window' && seen.push(e as unknown as SentWindow)) },
      ],
    });
    await lens.client.idle();
    const counted = () => seen.flatMap((w) => w.rows).reduce((n, row) => n + row.count, 0);
    respond(client);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(counted()).toBe(1);
    respond(client);
    respond(client);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toHaveLength(2);
    expect(counted()).toBe(3);

    await vi.advanceTimersByTimeAsync(50_300);
    await sendQueued(lens);
    expect(restWindows(collector)).toEqual([
      expect.objectContaining({ rows: [expect.objectContaining({ count: 3 })] }),
    ]);
    expect(counted()).toBe(3);
  });

  it('turns REST windows off with the rest of the REST metrics', async () => {
    const { collector, client, lens } = setup(undefined, { disable: ['rest'] });
    await settle();
    respond(client);
    await lens.flush();
    expect(restWindows(collector)).toEqual([]);
  });

  it("leaves the shared response readable for the bot's own response listener", async () => {
    const { collector, client, lens } = setup((url) =>
      url.includes('/callback')
        ? Response.json({ message: 'Interaction has already been acknowledged.', code: 40060 }, { status: 400 })
        : Response.json({ id: '1' }),
    );
    const bodies: string[] = [];
    client.rest.on(RESTEvents.Response, (_request, response) => {
      void (response as unknown as Response).text().then((text) => bodies.push(text));
    });
    await settle();
    await client.rest.get(`/channels/${CHANNEL_ID}`);
    const interaction = slash(client);
    client.emit(Events.InteractionCreate, interaction);
    await interaction.reply({ content: 'twice' }).catch(() => undefined);
    await flushed(lens);
    expect(bodies).toHaveLength(2);
    expect(bodies.every((body) => body.includes('"'))).toBe(true);
    expect(collector.events('interaction')[0]).toMatchObject({ outcome: 'error', errorCode: 40060 });
  });

  it('restores the original makeRequest whatever order two instances on one client shut down in', async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const { client } = makeDiscordClient(() => new Response(null, { status: 204 }));
      clients.push(client);
      const original = client.rest.options.makeRequest;
      const both = [0, 1].map(() =>
        createShardlens(client, {
          endpoint: 'https://collector.test',
          apiKey: 'slk_ingest_test',
          fetch: fakeCollector().fetch,
          logger: { warn: () => undefined },
        }),
      );
      for (const i of order) await both[i]?.shutdown({ timeoutMs: 10 });
      expect(client.rest.options.makeRequest).toBe(original);
    }
  });

  it('restores makeRequest and removes every listener on shutdown', async () => {
    const { client, lens } = setup();
    const wrapped = client.rest.options.makeRequest;
    const before = client.listenerCount(Events.InteractionCreate);
    expect(before).toBe(1);
    await lens.shutdown({ timeoutMs: 10 });
    expect(client.rest.options.makeRequest).not.toBe(wrapped);
    expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
    expect(client.rest.listenerCount(RESTEvents.Response)).toBe(0);
  });

  it('makes a second shutdown wait for the first one to finish sending', async () => {
    const collector = fakeCollector();
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).endsWith('/v1/config')) await new Promise((resolve) => setTimeout(resolve, 100));
      return collector.fetch(input, init);
    }) as typeof fetch;
    const { lens } = setup(undefined, { fetch: slow });
    await settle();
    lens.track('still_sending');
    // SIGINT from the terminal, then SIGTERM from the shard manager: the second handler must not exit mid-flush.
    const first = lens.shutdown({ timeoutMs: 1_000 });
    await lens.shutdown({ timeoutMs: 1_000 });
    expect(collector.events('custom')).toHaveLength(1);
    await first;
  });
});

describe('servers', () => {
  it('sends a full profile on join, and never the server owner', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const guild = Reflect.construct(Guild, [client, rawGuild()]) as Guild;
    client.emit(Events.GuildCreate, guild);
    client.emit(Events.GuildDelete, guild);
    await lens.flush();
    const [join] = collector.events('guild_join');
    expect(join?.info).toMatchObject({
      guild: GUILD_ID,
      name: 'Test <script>alert(1)</script> server',
      memberCount: 42,
      premiumTier: 1,
      boosts: 3,
      features: ['COMMUNITY'],
      preferredLocale: 'en-GB',
      channelCounts: { '0': 1, '2': 1 },
    });
    expect(join?.info).not.toHaveProperty('ownerId');
    expect(collector.events('guild_leave')[0]).toMatchObject({ guild: GUILD_ID, detectedAtStartup: false });
    expect(collector.raw()).not.toContain(USER_ID);
  });

  it("takes a fresh session's snapshot from Discord's server list, not the cache", async () => {
    const { collector, client, lens } = setup();
    await settle();
    client.emit(Events.ClientReady, client as Client<true>);
    // Removed while the shard was away: discord.js keeps it in the cache.
    client.guilds.cache.set(GUILD_ID, Reflect.construct(Guild, [client, rawGuild()]) as Guild);
    const added = snowflake(Date.now(), 2);
    const guilds = [{ id: added, unavailable: true }];
    // The nightly compat job runs this file against discord.js 15 too, where READY arrives on `client.ws`.
    if ((Events as Record<string, unknown>).ShardReady !== undefined) {
      client.emit('raw', { t: 'READY', d: { guilds } }, 0);
      client.emit('shardReady', 0, new Set());
    } else {
      (client.ws as unknown as { emit(event: string, ...args: unknown[]): void }).emit('ready', { guilds }, 0);
    }
    await lens.flush();
    expect(collector.events('guild_snapshot').at(-1)).toMatchObject({ shards: [0], guilds: [added] });
  });
});

describe('server outages', () => {
  it('reports a server as available again only after it saw that server go down', async () => {
    const { collector, client, lens } = setup();
    await settle();
    const guild = Reflect.construct(Guild, [client, rawGuild()]) as Guild;
    // discord.js announces every server as available while a shard starts: that is not the end of an outage.
    client.emit(Events.GuildAvailable, guild);
    client.emit(Events.GuildUnavailable, guild);
    client.emit(Events.GuildAvailable, guild);
    client.emit(Events.GuildAvailable, guild);
    await lens.flush();
    expect(collector.events('guild_availability').map((e) => e.available)).toEqual([false, true]);
  });
});

describe('custom events', () => {
  it('stamps a custom event when track() is called, not when its user hash is ready', async () => {
    const { collector, lens } = setup();
    const called = Date.now();
    lens.track('early_event', {}, { userId: USER_ID });
    const later = vi.spyOn(Date, 'now').mockReturnValue(called + 30_000);
    await settle();
    later.mockRestore();
    await lens.flush();
    const [event] = collector.events('custom');
    expect(event?.ts).toBeGreaterThanOrEqual(called);
    expect(event?.ts).toBeLessThan(called + 1_000);
  });

  it('tracks valid events, hashes the user and drops invalid ones without throwing', async () => {
    const { collector, lens } = setup();
    await settle();
    lens.track('ticket_opened', { category: 'billing' }, { userId: USER_ID, guildId: GUILD_ID });
    lens.track('Bad Name', {});
    lens.track('too_big', { blob: 'x'.repeat(300) });
    await flushed(lens);
    const events = collector.events('custom');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'ticket_opened', props: { category: 'billing' }, guild: GUILD_ID });
    expect(events[0]?.user).toMatch(/^h1:/);
    expect(lens.stats().internalErrors.track_invalid).toBe(2);
    expect(collector.raw()).not.toContain(USER_ID);
  });
});

describe('batch envelope', () => {
  it('identifies the app from the collector config and the SDK by name and version', async () => {
    const { collector, lens } = setup();
    await settle();
    lens.track('ping');
    await lens.flush();
    const body = JSON.parse(collector.batches[0]?.raw ?? '{}') as { app: { id: string }; sdk: { name: string } };
    expect(body.app.id).toBe(APP_ID);
    expect(body.sdk.name).toBe('@shardlens/discordjs');
  });
});
