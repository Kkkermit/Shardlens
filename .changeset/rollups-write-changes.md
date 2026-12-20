---
'@shardlens/collector': patch
---

The rollup job rewrites only what changed: far fewer database writes. Every minute it recomputes the last few minutes
of every chart, and it used to write every count back, changed or not, then recompute and write their hours and days
too. It now writes a count only when it moved, and recomputes an hour or day only when one of its minutes did. For a
bot running a command a second, that is about 90 rollup writes a minute instead of about 220, on MongoDB and
PostgreSQL alike, and a minute with nothing new writes nothing. On PostgreSQL, rows that didn't change are no longer
locked or rewritten, so the rollup tables stop growing dead rows for vacuum to clear.

On MongoDB, a minute in which the bot is quiet now costs the rollup job two reads instead of about twenty commands
and two writes, and one hour or day whose figures overflow no longer stops every other hour and day of that run from
being written.
