---
'@shardlens/discordjs': minor
'@shardlens/schema': patch
---

`gaugeIntervalMs` sets how often process and gateway gauges are sent: memory, event-loop delay, cache sizes, and each
shard's ping and server count. The default stays 30 seconds, at which a process with one shard stores 7 rows or
documents a window, about 20,000 a day, kept 30 days; a longer interval stores less. With the `mongodb` option, where
every write lands in your own database, gauges default to once a minute and batches to every 10 seconds. It takes 10 seconds to an hour,
and a value that isn't a number gives the default. Above a minute, shard pings still go every 30 seconds, so the
dashboard and the "Shards not reporting" alert don't take a quiet shard for a down one. `disable: ['process']` still
turns gauges off.
