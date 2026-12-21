---
'@shardlens/collector': minor
---

On MongoDB, rollups (`shardlens_rollup_1m`, `_1h` and `_1d`) take half the room. Each keeps only the latency buckets
from its first count to its last, and no longer stores its dimensions a second time as text. A bot running 1,000
commands a day over 8 commands and 15 servers now adds about 560 KB of hourly rollups a day, indexes included, instead
of 1.2 MB: 13 months of them take about 220 MB of the Atlas free tier's 512 MB instead of 460 MB. Every chart and
percentile is unchanged.

The first start on this version upgrades the rollups already stored, 1,000 at a time, in one process of the bot while
the others start as usual. Charts read both layouts meanwhile, and an upgrade cut off partway is finished by the next
start, or within the hour. Update every process of the bot, and a collector image on the same database, together: an
older collector reads percentiles from upgraded rollups wrong, and if it runs the background jobs it leaves upgraded
minutes out of the hour and day it recomputes.
