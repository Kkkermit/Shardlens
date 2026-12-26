---
'@shardlens/collector': minor
---

Write only what changed, on both engines. Together with the SDK's hourly `refreshGuildCounts`, an idle bot in 85 servers
on MongoDB went from about 76 operations and 47 writes a minute to 11 and 2 between rounds (the job lease's three
renewals are counted as operations):

- A server's profile sent again unchanged is no longer rewritten. `updatedAt` in the API is now when it last changed, or
  the bot last joined or left.
- A minute of REST calls stores a record of refused requests only when there were some.
- A registered command that hasn't changed is written once a day instead of every hour.
- On MongoDB, the every-minute rollup job marks only the minutes it changes, and unique-user counts are written only
  when they changed.
