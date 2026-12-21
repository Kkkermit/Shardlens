---
'@shardlens/collector': patch
---

Fewer database reads and writes for every batch the SDK sends:

- An app's settings and live salt periods are read once every 30 seconds instead of once per batch.
- A server's first and last command time is written once a minute it ran commands, instead of once per batch.
- On MongoDB, each process remembers the unique-user documents it stored today, so a user costs one write per scope a
  day instead of one per command. At 6,000 commands a minute that was over 80% of the database's operations.
- Unique users are counted by what the dashboard shows (everyone, each command, each server). Counts by language and
  install type were written for every run but never shown; they are no longer kept.
- On PostgreSQL, the unique-user job no longer rewrites counts that haven't changed.
- Unique users are recounted every 15 minutes instead of 5. Each recount reads every unique-user row of the salt
  period, which grows all month.
- On MongoDB, a connection idle for a minute is closed (each holds about a megabyte on the server), unless the
  connection string sets `maxIdleTimeMS`.
- When an API key was last used is written at most every 15 minutes instead of every minute.
