import { hostname } from 'node:os';
import type { monitorEventLoopDelay } from 'node:perf_hooks';
import { cutText, type SourceInfo, uuidv7 } from '@shardlens/core';
import type { EventInput } from '@shardlens/schema';
import { type Client, version as djsVersion, Routes } from 'discord.js';
import { shardIds, shardPings } from './gateway.js';
import { shardOf } from './guilds.js';

/** Shards (and cluster) this process owns: discord-hybrid-sharding, ShardingManager, or internal sharding. */
export function detectSource(client: Client, instance: string): SourceInfo {
  const cluster = (client as unknown as { cluster?: { id?: unknown; shardList?: unknown } }).cluster;
  const wsShards = shardIds(client);
  if (cluster && typeof cluster.id === 'number') {
    const list = Array.isArray(cluster.shardList) ? cluster.shardList.filter((s) => typeof s === 'number') : wsShards;
    return { shards: list, cluster: cluster.id, instance };
  }
  // discord.js 14's ShardClientUtil lists the process's shards; 15's has no `ids`, and its gateway manager knows them.
  const ids: unknown = client.shard?.ids;
  if (Array.isArray(ids)) return { shards: ids.filter((s) => typeof s === 'number'), instance };
  return { shards: wsShards, instance };
}

export function defaultInstance(): string {
  return `${hostname()}:${process.pid}`.slice(0, 128);
}

export function ownsShardZero(client: Client): boolean {
  return shardIds(client).includes(0);
}

const pingGauges = (client: Client) =>
  shardPings(client).map((s) => ({ name: 'shard.ping_ms', shard: s.shard, value: s.ping }));

/** `pings`: false when {@link pingWindow} sends them on their own. */
export function gaugeWindow(
  client: Client,
  loop: ReturnType<typeof monitorEventLoopDelay> | undefined,
  pings: boolean,
): EventInput {
  const mem = process.memoryUsage();
  const perShard = new Map<number, number>();
  for (const g of client.guilds.cache.values()) {
    const shard = shardOf(g);
    perShard.set(shard, (perShard.get(shard) ?? 0) + 1);
  }
  const gauges: { name: string; shard?: number; value: number }[] = [
    ...(pings ? pingGauges(client) : []),
    ...shardIds(client).map((id) => ({ name: 'shard.guilds', shard: id, value: perShard.get(id) ?? 0 })),
    { name: 'memory.rss_bytes', value: mem.rss },
    { name: 'memory.heap_used_bytes', value: mem.heapUsed },
    { name: 'cache.users', value: client.users.cache.size },
    { name: 'cache.channels', value: client.channels.cache.size },
  ];
  if (loop) {
    const p99 = loop.percentile(99) / 1e6;
    if (Number.isFinite(p99)) gauges.push({ name: 'eventloop.p99_ms', value: p99 });
    loop.reset();
  }
  return { id: uuidv7(), ts: Date.now(), type: 'gauge_window', gauges: gauges.slice(0, 500) };
}

/** Each shard's ping on its own, or `undefined` before any shard has one. */
export function pingWindow(client: Client): EventInput | undefined {
  const gauges = pingGauges(client);
  return gauges.length === 0 ? undefined : { id: uuidv7(), ts: Date.now(), type: 'gauge_window', gauges };
}

/** `app_info` with Discord's approximate counts, SKUs, dashboard allow-list and the identify budget (shard 0 only). */
export async function appInfo(client: Client<true>): Promise<EventInput> {
  const app = await client.application.fetch();
  const owner = app.owner;
  const dashboardUserIds = !owner
    ? []
    : 'members' in owner
      ? [...owner.members.values()].filter((m) => Number(m.membershipState) === 2).map((m) => m.user.id)
      : [owner.id];
  // `fetchSKUs` is missing before discord.js 14.15; without it, the rest of the event still goes.
  const skus = typeof app.fetchSKUs === 'function' ? await app.fetchSKUs().catch(() => undefined) : undefined;
  const gateway = (await client.rest.get(Routes.gatewayBot()).catch(() => undefined)) as
    { session_start_limit?: { remaining?: number; total?: number } } | undefined;
  const limit = gateway?.session_start_limit;
  return {
    id: uuidv7(),
    ts: Date.now(),
    type: 'app_info',
    name: cutText(String(app.name ?? 'unknown'), 100),
    approximateGuildCount: app.approximateGuildCount ?? null,
    approximateUserInstallCount: app.approximateUserInstallCount ?? null,
    approximateUserAuthorizationCount: app.approximateUserAuthorizationCount ?? null,
    dashboardUserIds: dashboardUserIds.slice(0, 100),
    eventWebhooksStatus: app.eventWebhooksStatus ?? null,
    skus: skus
      ? [...skus.values()].slice(0, 200).map((s) => ({ id: s.id, name: cutText(s.name, 100), type: Number(s.type) }))
      : [],
    ...(typeof limit?.remaining === 'number' ? { sessionStartRemaining: limit.remaining } : {}),
    ...(typeof limit?.total === 'number' ? { sessionStartTotal: limit.total } : {}),
    nodeVersion: process.version.slice(0, 32),
    libVersion: String(djsVersion).slice(0, 32),
  };
}

/** Global commands and their subcommands, so the dashboard can list registered-but-unused commands. */
export async function commandRegistry(client: Client<true>): Promise<EventInput> {
  const commands = await client.application.commands.fetch();
  return {
    id: uuidv7(),
    ts: Date.now(),
    type: 'command_registry',
    commands: [...commands.values()].slice(0, 5000).map((c) => ({
      id: c.id,
      name: cutText(c.name, 32),
      type: Number(c.type),
      ...(c.guildId ? { guild: c.guildId } : {}),
      subcommands: (c.options ?? [])
        .filter((o) => Number(o.type) === 1 || Number(o.type) === 2)
        .flatMap((o) => {
          const nested = 'options' in o && Array.isArray(o.options) ? o.options : [];
          return Number(o.type) === 2 && nested.length > 0
            ? nested.map((s: { name: string }) => `${o.name} ${s.name}`.slice(0, 65))
            : [o.name.slice(0, 65)];
        }),
    })),
  };
}
