---
'@shardlens/discordjs': minor
---

`refreshGuildCounts` refreshes every server's member count once an hour, instead of starting again as soon as it is
through: a bot in 85 servers makes about 2,000 Discord calls a day for it instead of 43,000. Servers still go one every
two seconds, and a server's profile sent for another reason now carries the refreshed count too, so it no longer jumps
back to the count from when the bot started.

With `gaugeIntervalMs` above a minute, shard pings are sent once a minute instead of every 30 seconds.
