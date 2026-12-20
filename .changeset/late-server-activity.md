---
'@shardlens/collector': patch
---

A batch that arrives late, such as one sent again after an outage or replayed from the spool, sets a server's first
command time again. Server activity is written once a minute per server, and a run older than the last minute written
used to be skipped, so the first command time, and with it whether the server counts as activated within a day of
adding the bot, could come out later than it was.
