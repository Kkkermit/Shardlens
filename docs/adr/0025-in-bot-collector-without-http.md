# 0025. Run the in-bot collector without HTTP unless it serves the dashboard

- Status: Accepted
- Date: 2026-12-20

## Context

With `createShardlens(client, { mongodb })`, every bot process runs the collector itself
([0022](0022-mongodb-storage-engine.md)). Each one built the whole Fastify server (every route, the OpenAPI document,
sessions, rate limiting, the dashboard's file handler) even when it served no dashboard, and the SDK reached it
through `app.inject`. That added about 29 MB of resident memory per process, 22 MB of it JavaScript heap, and a
sharded bot paid it in every process.

The SDK calls three routes only, with the app's ingest key: `GET /v1/config`, `POST /v1/ingest` and
`POST /v1/privacy/erase`. The ingest key reaches no other route.

## Decision

**One implementation of the SDK's routes.** The logic of those three routes lives in framework-free functions in
`apps/collector/src/sdk-api/` (`config.ts`, `ingest.ts`, `erase.ts`). Each takes the collector's dependencies, the
authenticated app and the request's parts, and returns a status, headers and a JSON body. The Fastify routes call them,
so the standalone collector, the process that serves the dashboard and a bot without one answer the same way.

**A `fetch` without a server.** In a bot process that serves no dashboard, `MongoCollector.fetch` is
`sdk-api/fetch.ts`: it answers those three paths, signed in as the app's ingest key, and nothing else (404
`not_found` for another path, 405 for another method). It keeps `inProcessFetch`'s contract: the same statuses and JSON
bodies, `retry-after` on 503, and a rejection with the signal's reason once the request's signal aborts.

**Validation stays at the in-process boundary.** What reaches the collector from the SDK carries data from Discord
and its users, so it is checked as if it came over the network. The handlers keep every check of the routes (the zod
`parseBatch`, the gzip size guard, `invalid_json`, `audit_mode_disabled`, `app_mismatch`, events too old or in the
future, clock-skew correction, at most 16 batches in flight), and the fetch makes the checks Fastify makes before a
route runs: the key, the body's content type and size limit, JSON parsing that refuses prototype-poisoning keys (with
`secure-json-parse`, as Fastify does), NUL bytes, each route's rate limit, and the error handler's answers (400 for
input the database refuses, 500 with a request ID that is logged). Where Fastify refuses a body, the fetch answers with
Fastify's own code (`FST_ERR_CTP_BODY_TOO_LARGE` and the like), as the server does. An integration test sends the same
requests to the server and to the fetch and compares status and body.

**One start-up.** `prepareCollector` (`src/bootstrap.ts`) does what every collector does after migrations: registers
the app, builds partitions or indexes, stores keys, applies `mode` and `rawRetentionDays` with their audit entry,
makes sure salts exist and starts live updates; `start(log)` then starts the sink, the ClickHouse mirror and the jobs.
`startCollector` builds the HTTP server on it, and the in-bot collector without a dashboard uses it as it is, so the
two can't drift. Without Fastify there is no pino: a small logger writes lines in pino's format at the configured
`logLevel`.

**What loads when.**

| The process                      | Loads                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| Serves no dashboard              | The MongoDB driver and store, zod, `@shardlens/schema`, the SDK's routes, live, jobs    |
| Finds the dashboard's port taken | The same: the port is tried with `node:net` before the server is loaded                 |
| Serves the dashboard             | Those, and Fastify with its plugins, pino, every route and OpenAPI (dynamic `import()`) |

`pg`, `mysql2` and the ClickHouse client are never loaded on MongoDB. If the port is taken between the check and the
listen, the process stops the server it built and carries on without one, as before.

The process that serves the dashboard keeps answering its own SDK through the server (`inProcessFetch`, `app.inject`):
the server is loaded there anyway, so the fetch without a server would save nothing, and that process then answers
the SDK exactly as the standalone collector does.

## Consequences

- A bot process that serves no dashboard uses about 10 MB less resident memory and 8 MB less heap than before (medians
  of three runs: +19.5 MB RSS and +14.1 MB heap over a discord.js client, from +29.2 MB and +22.1 MB). A sharded bot
  saves it in every process but the one serving the dashboard. What remains is mostly the MongoDB driver (about 7 MB
  of heap), zod and the wire schema (about 4 MB). The process that serves the dashboard uses what every process used
  before (+30.0 MB RSS and +22.7 MB heap, from +32.1 MB and +22.7 MB).
- A check Fastify makes before one of the SDK's routes (a body limit, a content-type parser, a mapping in the error
  handler, a rate limit) must also be made in `sdk-api/fetch.ts`. The parity test catches the cases it covers.
- Without the dashboard, `MongoCollector.fetch` answers only the SDK's three routes. The ingest key it signs in with
  reached nothing else; the public paths (health checks, the OpenAPI document, badges) now answer 404 there.
- A wrong method gets 405 from the fetch, where Fastify answers 404.
- A test builds the published bundle and checks that `@shardlens/collector/mongodb` imports neither Fastify, the
  routes, OpenAPI nor `pg` before its code runs, and that a process started without a dashboard never loads them.
