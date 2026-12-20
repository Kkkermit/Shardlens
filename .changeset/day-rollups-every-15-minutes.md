---
'@shardlens/collector': patch
---

Today's daily totals are refreshed every 15 minutes instead of every minute, which saves most of their writes. Only
ranges that start more than 13 months back and the weekly server cohorts read daily totals; every other chart reads
minutes or hours and is still about a minute behind. On MongoDB the rollup job used to rewrite nearly every one of
today's day documents each minute: it now writes each about once every 15 minutes, and a minute's run sends three
fewer commands. On PostgreSQL it reads today's minute rows every 15 minutes instead of every minute. A day left
behind is recorded in the database (a new `rollup_days_behind` table on PostgreSQL, a `shardlens_rollup_days_behind`
collection on MongoDB) and caught up by the next refresh, even after a restart days later. Late events into earlier
days are still counted in their day at once.
