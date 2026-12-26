import { Guild } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { CountRefresher, guildUpdate } from '../src/guilds.js';
import { GUILD_ID, makeDiscordClient, rawGuild } from './helpers.js';

describe('refreshGuildCounts', () => {
  it('refreshes approximate member counts one server at a time, never reading presences', async () => {
    const urls: string[] = [];
    const { client } = makeDiscordClient((url) => {
      urls.push(url);
      return Response.json({
        ...rawGuild(),
        approximate_member_count: 1234,
        // Long enough that it can't turn up by chance in the event's ID or timestamp.
        approximate_presence_count: 987_654_321_987,
      });
    });
    const guild = Reflect.construct(Guild, [client, rawGuild()]) as Guild;
    client.guilds.cache.set(GUILD_ID, guild);
    const refresher = new CountRefresher();
    const event = await refresher.next(client);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(`/guilds/${GUILD_ID}`);
    expect(urls[0]).toContain('with_counts=true');
    expect(event).toMatchObject({ type: 'guild_update', info: { guild: GUILD_ID, memberCount: 1234 } });
    expect(JSON.stringify(event)).not.toContain('987654321987');
    client.removeAllListeners();
  });

  it('goes over the servers once an hour, not all day', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      const urls: string[] = [];
      const { client } = makeDiscordClient((url) => {
        urls.push(url);
        return Response.json({ ...rawGuild({ id: /guilds\/(\d+)/.exec(url)?.[1] }), approximate_member_count: 7 });
      });
      const refresher = new CountRefresher();
      // No server yet, as while a shard is still starting: that doesn't use the hour up.
      expect(await refresher.next(client)).toBeUndefined();
      const ids = [GUILD_ID, '112233445566778900'];
      for (const id of ids) client.guilds.cache.set(id, Reflect.construct(Guild, [client, rawGuild({ id })]) as Guild);
      const round = async () => {
        for (let i = 0; i < 5; i++) await refresher.next(client);
      };
      await round();
      expect(urls).toHaveLength(2);
      vi.advanceTimersByTime(59 * 60_000);
      await round();
      expect(urls).toHaveLength(2);
      vi.advanceTimersByTime(60_000);
      await round();
      expect(urls).toHaveLength(4);
      for (const id of ids) expect(urls.filter((url) => url.includes(id))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the refreshed count when the server changes in some other way', async () => {
    const { client } = makeDiscordClient(() => Response.json({ ...rawGuild(), approximate_member_count: 1234 }));
    client.guilds.cache.set(GUILD_ID, Reflect.construct(Guild, [client, rawGuild()]) as Guild);
    await new CountRefresher().next(client);
    const guild = client.guilds.cache.get(GUILD_ID) as Guild;
    expect(guildUpdate(guild, true)).toMatchObject({ info: { memberCount: 1234 } });
    expect(guildUpdate(guild)).toMatchObject({ info: { memberCount: 42 } });
  });
});
