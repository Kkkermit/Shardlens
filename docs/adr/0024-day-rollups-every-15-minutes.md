# 0024. Carry today's figures up to the day rollups every 15 minutes

- Status: Accepted
- Date: 2026-12-20

## Context

The every-minute rollup job recomputes recent minutes, then carries what changed up to hours and days. A profiler run
of a bot on MongoDB at 10 commands a minute showed it rewriting about 26 day documents a minute, as many as hour
documents: nearly every group of today's day changed each minute. On PostgreSQL the day cascade reads all of today's
minute rows every run.

Day rollups are read by ranges that start more than 395 days back and by the weekly server cohort chart. Neither needs
today's figures fresher than a quarter of an hour. Hours are read by nearly every chart, so they stay a minute behind.

A run that leaves today's days behind must not leave them wrong for good: a collector can stop after such a run and
start again days later, or another process can take the job over.

## Decision

**Most runs leave today's days behind.** The scheduler passes `days: false` to `JobStorage.runRollups`, and `true` on
a leader's first run, on the first run of a UTC day (so yesterday's figures are final as it ends), and once 15 minutes
have passed since the last run with days that finished. A run that fails isn't counted, so the next one refreshes
days. `days` defaults to true, so a direct call (tests, the CLI) carries everything up as before.

A run without days still carries minutes up to hours, and still carries up to days any day that isn't the current UTC
day, so a late event into an older day is counted at once.

**The day left behind is recorded, in storage.** Before a run without days finishes, it records today in
`rollup_days_behind` (PostgreSQL, a migration) or `shardlens_rollup_days_behind` (MongoDB): PostgreSQL first thing, as
its windows always reach today; MongoDB once it leaves a group of today behind, before its own minute marks go, so a
run that dies before recording the day is carried up again by the next. A run with days recomputes every group of
each recorded day, once its own minutes and hours are written, from minutes (PostgreSQL) or hours (MongoDB) from the
minute-rollup floor on, and from single events before it while those are kept, as any recompute does. It writes only
what differs from what is stored, deletes what is no longer produced on MongoDB, skips and lists a group whose figures
overflow, and then forgets those days. On MongoDB the record is read by the first check of every run, in the same
round trip, so a quiet run still costs two commands, and today is recorded once per day.

The design first considered had no record: a run with days would recompute today, and yesterday as well on a
process's first run and on the first run after midnight. A collector that stopped after a run without days and started
again two days later would have left the last day short for good; the record closes that, for two commands every 15
minutes.

## Consequences

- On MongoDB, day documents are written about once every 15 minutes per group instead of every minute, and a run
  without days sends three fewer commands. On PostgreSQL, today's minute rows are read every 15 minutes instead of
  every minute.
- Today's daily figures, read by ranges over 13 months and the weekly server cohorts, can be up to 15 minutes old.
  Every other chart reads minutes or hours and is still about a minute behind.
- A downgrade to a collector without migration `014_rollup_days_behind` is refused on PostgreSQL, as with any
  migration.
- A day recorded behind and older than both the minute-rollup floor (14 days) and raw retention stays as it was, as
  every recompute leaves such a period alone; that takes a collector stopped for longer than both.
