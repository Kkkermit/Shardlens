---
'@shardlens/collector': patch
---

Turning audit mode off stops every process from storing who ran what at once. Ingest now keeps an app's settings for
30 seconds, so a process other than the one whose dashboard made the change went on accepting audit batches, with
the people who ran each command, until its copy expired. Audit batches now check the mode in the database.
