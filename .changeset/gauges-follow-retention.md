---
'@shardlens/collector': minor
'@shardlens/schema': patch
---

Gauges (memory, ping, cache sizes) are kept no longer than single events, and at most 30 days as before. With
`rawRetentionDays: 14`, or the same choice in Settings, they now go after 14 days: the first daily job after the upgrade
deletes the older ones. If you never chose a number, nothing changes.
