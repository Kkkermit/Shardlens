---
'@shardlens/collector': patch
---

The collector inside your bot (the `mongodb` option) loads no HTTP server unless it serves the dashboard, and uses less
memory: about 10 MB less per bot process (8 MB of it JavaScript heap), in every process of a sharded bot but the one
serving the dashboard. It answers the SDK with the same code and checks as before, without Fastify, the routes or the
OpenAPI document. A process given `dashboard` checks the port first, and leaves the server unloaded when another
process of the bot already serves it there.
