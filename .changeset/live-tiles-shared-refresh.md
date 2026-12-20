---
'@shardlens/collector': patch
---

Live tiles cost the database the same however many streams are open. Every open stream (each dashboard tab, or each
of up to 100 streams on a public demo) read the last five minutes of interactions every 10 seconds on its own; the
response time, shard and server tiles are now read once every 10 seconds per app and shared by all its streams.
