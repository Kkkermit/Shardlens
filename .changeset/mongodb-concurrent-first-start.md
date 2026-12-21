---
'@shardlens/collector': patch
---

Every process of a sharded bot can now start at once on a new MongoDB database. They used to store the same key
twice before the index that tells keys apart existed, and from then on every start failed while building that index,
so nothing was recorded. Indexes are now made before any key is stored, and a database left with copies of a key is
repaired at the next start.
