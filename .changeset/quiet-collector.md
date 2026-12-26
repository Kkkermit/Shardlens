---
'@shardlens/collector': minor
---

Write only what changed, on both engines. An idle bot in 85 servers on MongoDB, with `refreshGuildCounts` on, went from
about 77 operations and 45 writes a minute to 29 and 3:

- A server's profile sent again unchanged is no longer rewritten. `updatedAt` in the API is now when it last changed.
- A minute of REST calls stores a record of refused requests only when there were some.
- A registered command that hasn't changed is written once a day instead of every hour.
- On MongoDB, the every-minute rollup job marks only the minutes it changes, and unique-user counts are written only
  when they changed.
