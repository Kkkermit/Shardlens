---
'@shardlens/discordjs': patch
---

A `mongodb.rawRetentionDays` the collector can't use, such as a string or `NaN` read from an environment variable, is
now ignored with a warning, and the dashboard's setting is used. The in-bot collector used to refuse to start with it,
so nothing was recorded, behind a warning that said MongoDB couldn't be reached.
