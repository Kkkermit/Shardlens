import { createShardlens } from '@shardlens/discordjs';
import { Client, GatewayIntentBits } from 'discord.js';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

createShardlens(client, {
  mongodb: {
    uri: process.env.MONGODB_URI!,
    // Single events for 14 days instead of 35. Charts by hour and day are kept regardless.
    rawRetentionDays: 14,
  },
});

await client.login(process.env.DISCORD_TOKEN);
