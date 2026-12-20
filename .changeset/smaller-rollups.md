---
'@shardlens/collector': patch
---

Smaller rollups. On MongoDB, a latency histogram is stored without its empty buckets at the end: most latencies leave
the top half of its 40 buckets empty, and that half was most of a rollup document's size. On both databases, a REST
window's zero counts of invalid requests (401, 403, 429) no longer become rollup rows or documents for every minute,
hour and day; a status with no invalid requests in a period now has no row instead of a row of zero.
