---
'@shardlens/collector': minor
'@shardlens/discordjs': minor
---

Choose how many days single events (commands, REST calls, custom events, …) are kept from your code or the collector's
environment, instead of the dashboard's Settings. They are most of what Shardlens stores, so fewer days take less space
and, on MongoDB, fewer deletes:

```ts
createShardlens(client, { mongodb: { uri: process.env.MONGODB_URI!, rawRetentionDays: 14 } });
```

- `rawRetentionDays` (7 to 90) on the SDK's `mongodb` option, on `startMongoCollector` and on `startEmbeddedCollector`,
  and `SHARDLENS_RAW_RETENTION_DAYS` for the collector image. Each process applies it as it starts and records the
  change in the admin audit, as `SHARDLENS_MODE` does for the mode.
- A dashboard served by a collector given the number shows it in **Settings → General** but can't change it:
  `GET /v1/settings` answers `rawRetentionDaysSetByEnvironment`, and `PUT /v1/settings` refuses another number with a
  409 `raw_retention_set_by_environment`.

Charts by hour and day are kept regardless; command and server details, funnels and retention cohorts reach back only
as far as single events are kept.
