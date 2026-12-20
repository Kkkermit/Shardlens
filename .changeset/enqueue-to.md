---
'@shardlens/core': minor
---

`ShardlensClient.enqueue` takes an optional `{ to: 'collector' | 'exporters' }`, for an adapter that gives exporters
an event often and the collector a coarser aggregate of the same data, as the discord.js adapter now does with REST
calls.
