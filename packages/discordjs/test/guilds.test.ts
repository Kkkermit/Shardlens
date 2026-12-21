import { Guild } from 'discord.js';
import { describe, expect, it } from 'vitest';
import { CountRefresher } from '../src/guilds.js';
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
});
