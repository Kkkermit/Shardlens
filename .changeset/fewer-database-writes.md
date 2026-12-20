---
'@shardlens/core': patch
'@shardlens/discordjs': patch
'@shardlens/schema': patch
---

Fewer database writes, whatever your bot does. REST calls are sent once a minute instead of at every flush (every
5 seconds by default): one window per minute, stamped within the minute its calls were made, so a bot calling 7 routes
writes 7 rows or documents a minute for them instead of about 84, and charts show the same numbers (they read REST
calls by the minute at the finest). `lens.flush()` and `shutdown()` still send the calls counted so far. SDK health
goes with the first batch, then once a minute, and at once when a new kind of problem appears (a drop, a failed send,
an internal error), instead of with every batch: one write a minute instead of twelve. Prometheus and OpenTelemetry
exporters still get REST calls at every flush.
