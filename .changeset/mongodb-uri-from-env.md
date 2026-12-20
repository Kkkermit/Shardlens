---
'@shardlens/discordjs': patch
---

`mongodb: { uri: process.env.MONGODB_URI, ... }` type-checks: `uri` may be undefined, as an environment variable is
when it isn't set. As with `mongodb: process.env.MONGODB_URI`, the SDK then warns once and records nothing.
