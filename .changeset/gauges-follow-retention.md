---
'@shardlens/collector': minor
'@shardlens/schema': patch
---

Gauges (memory, ping, cache sizes, Discord's approximate server and install counts) are kept no longer than single events, and at most 30 days as before. With
`rawRetentionDays: 14`, or the same choice in Settings, they now go after 14 days: the first daily job after the upgrade
deletes the older ones. If you never chose a number, nothing changes.

- A longer retention saved in Settings takes effect at once on PostgreSQL: events of the added days were refused for up
  to an hour.
- The "Shards not reporting" alert gives a shard at least two minutes, whatever the rule's window, as pings can be a
  minute apart.
