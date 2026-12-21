# 0022. Store everything in the bot's own MongoDB, as a second storage engine

- Status: Accepted (amended 2026-12-21)
- Date: 2026-11-24

## Context

Setting Shardlens up asks too much of a bot owner: a server with Docker, a domain, PostgreSQL, Caddy, five secrets and
two keys, or embedded mode with PGlite (Node 24.11+, 350–550 MB of memory, one process only, a data folder that many
bot hosts wipe on redeploy). Owners said it is hard to deploy, costs money to run and is confusing.

Most of them already run MongoDB for the bot itself (often Atlas, often its free tier), with the URI in the bot's
`.env`. They asked to keep their analytics there, with the same dashboard and every feature, and to keep the
PostgreSQL collector as the other option.

[0012](0012-embedded-mode-on-pglite.md) and [0019](0019-event-sinks.md) turned a second storage engine down: about
2,000 lines of SQL would have to exist twice. That reasoning still holds; what changed is the weight given to setup.
The owner chose full parity on MongoDB over a smaller first version.

Constraints from the Atlas free tier, where many of these bots live: 100 operations per second, 0.5 GB of storage,
500 collections, a weekly data-transfer allowance.

## Decision

**One HTTP layer, two stores.** The collector's storage is behind the `Store` interface
([0021](0021-storage-behind-one-interface.md), `apps/collector/src/storage/store.ts`). `PostgresStore` holds today's
SQL; `MongoStore` implements the same interface on MongoDB. Routes, validation, authentication, rate limits, CSRF, the
dashboard, `@shardlens/client` and the OpenAPI document are shared, so the second engine is storage and queries only.

**Three ways to run it, all on the owner's MongoDB:**

- **In the bot, nothing else to run.** `createShardlens(client, { mongodb: process.env.MONGODB_URI })`. Once the bot
  knows its application ID, the SDK loads `@shardlens/collector/mongodb` (an optional peer) and hands it its batches
  in process, through the SDK's `fetch` hook answered by Fastify's `inject` (or, since
  [0025](0025-in-bot-collector-without-http.md), without Fastify in a process that serves no dashboard), so batching,
  retries, the spool and validation are the same code paths as with a collector. No keys, no ports, no Docker. Every process of a sharded
  bot writes to the same database and shares one set of keys, generated once per app; background jobs run in one of
  them at a time, on a lease in MongoDB. The dashboard can be served from the bot (`dashboard: { port }`); the first
  process to take the port serves it.
- **The dashboard on demand.** `npx shardlens dashboard` finds the connection string in the environment or the bot's
  `.env`, runs the collector from the `@shardlens/collector` installed beside the bot, and serves the dashboard on
  `127.0.0.1`.
- **A hosted dashboard.** The collector image starts on MongoDB when `DATABASE_URL` is a `mongodb://` or
  `mongodb+srv://` URL, for a public dashboard, alerts, reports and webhook events on any host, with no PostgreSQL.
  It needs no session secret or settings key of its own: it uses the ones the bot generated.

**One-time sign-in links.** A dashboard run from a terminal or in the bot prints a link that signs its owner in with
the owner's rights, settings included: whoever can see it already holds the database. Each link works once, within 15
minutes, and lives in that process's memory only. Collectors started from the image, or in embedded mode, don't offer
them (a migration lets PostgreSQL hold such sessions all the same, so the session type is the same on both stores).

**Data model.** Collections are prefixed `shardlens_` in the database the URI names (or `shardlens`), so they sit
beside the bot's own without clashing: one per PostgreSQL table, with the columns in camelCase and NULL columns left
out. A single event's `_id` is its UUIDv7, which makes a retried batch a no-op, as the event ID primary keys do in
PostgreSQL. There are no transactions and no change streams, so a standalone server works as well as a replica set
or Atlas: where PostgreSQL relies on a transaction, every MongoDB write is an insert by `_id`, an upsert or a
conditional update, so a batch that failed partway is completed when the SDK sends it again. Rollups are recomputed
for each dirty minute and written by a deterministic `_id`, replacing documents rather than incrementing them, so a
recompute is idempotent and late events are handled the way PostgreSQL handles them. Most of each run's window is
what the previous run wrote, so a recompute writes only the documents whose content changed, and carries only their
groups up to hours and days; every group of a minute still marked by a run that stopped partway is carried up whole,
so no hour or day is left behind its minutes. Today's day documents are the exception: they are carried up every 15
minutes, and every day a run leaves behind is recorded until a later run recomputes it
([0024](0024-day-rollups-every-15-minutes.md)). A run with no marked minute and no single event in its recent window
stops after one aggregate that checks for both. Retention is the same daily job
as on PostgreSQL, deleting by time with each app's settings as they stand; sessions and live-tile shares expire by TTL
index. Indexes are created when their layout version changes, so a start costs one read.

**One clock.** Every process of a bot runs a collector on its own host's clock, and one of them, the holder of a lease
in `shardlens_leases`, runs the background jobs. Lateness, skew and the rollup windows are judged by MongoDB's clock,
measured from each process (`Store.now`), and leases expire by the server's `$$NOW`, so a host whose clock is a few
minutes off loses no rollups and takes no lease early.

**Same privacy model.** User IDs are hashed in the bot with the period's salt, as before. Salts live in
`shardlens_salts` and are deleted seven days after their period ends, as on PostgreSQL, which makes the hashes they
produced unlinkable; unique-user rows go with them. The audit key is never stored in MongoDB (an environment variable
or option only). There is still no per-user view and no `groupBy: user`.

**Secrets.** The session secret, settings key and the app's ingest, read and activity keys are generated on the first
start and kept in `shardlens_secrets`. Anyone who can read that database can read them, and with them use the
dashboard; that is no more than the database itself gives. `SHARDLENS_SETTINGS_KEY` in the environment (or the
`settingsKey` option) overrides the stored settings key for owners who want them apart. Generated keys carry their own
label, so keys set in the image's environment and the bot's never revoke each other.

**Sized for the free tier.** Writes are batched per flush (an `insertMany` per event collection in the batch, a
`bulkWrite` per upsert target), live tiles cost nothing while no dashboard is open, and the job leader's lease is
renewed three times a minute. Single events keep the same 35-day default as on PostgreSQL, changed in Settings, and
long-range charts read hourly and daily rollups.

**Parity is tested, not promised.** The collector's integration suites run against both stores (MongoDB 7.0 and 8.0
as a standalone server in CI), and MongoDB's own suites compare its answers with PostgreSQL's for the same data, so an
answer that differs between engines fails CI.

## Consequences

- Setting Shardlens up with MongoDB is one option and one install. The PostgreSQL collector, embedded mode on PGlite,
  sinks and ClickHouse keep working as they do.
- Every new query, metric or admin feature is now written twice, once per store, and is covered by the shared suites.
  This is the cost 0012 and 0019 avoided; it is accepted.
- MongoDB mode has no ClickHouse mirror (the image refuses `CLICKHOUSE_URL` with a MongoDB `DATABASE_URL`), and sinks
  are unnecessary there: the data already lives in the owner's database.
- A bot past the free tier's 100 operations per second needs a paid MongoDB tier or the PostgreSQL collector; the docs
  say where that line is.
- Moving data between the two stores isn't automated.

## Amendment (2026-12-21): smaller rollups, upgraded in place

Atlas's free tier counts uncompressed data and indexes against its 512 MB, and hourly rollups, kept 13 months, took
most of it. A simulated day of a personal bot (1,000 commands over 8 commands and 15 servers, 100 users, written
through `ingest.write`, then `backfillRollups`) left 1,535 hourly documents of 680 bytes, plus 75 bytes of index each:
about 460 MB after 13 months. Two fields were most of a document: the latency histogram, all 40 buckets (321 bytes,
nearly all zeros on either side of a few hundred milliseconds), and `dimsKey` (99 bytes), the dimensions again as JSON.
Leaving off the empty buckets at the end of a histogram, which came first, brought the same day to 1,529 documents of
about 500 bytes: about 350 MB after 13 months.

Rollups are now written in layout 2:

- A histogram is stored from its first bucket with a count to its last (`hist`), with the bucket it starts at (`h0`,
  left out when 0). An empty one is left out, which reads as PostgreSQL reads a `NULL` histogram. Every read puts the
  histogram back from bucket 0 first (`HIST_FROM_ZERO`, once per document), so layout 1's arrays, which start there with
  no `h0`, read the same, and percentiles over a year of hourly rollups take as long as before.
- `dimsKey` is gone. `_id` still hashes it, worked out from `dims`, so a document keeps its `_id` from one layout to the
  other and an upgrade rewrites it in place. `dims` is stored in name order, as parsing a `dimsKey` gives it, so the
  rollup job finds a group's minutes (or hours) by `dims` in layout 2 and by `dimsKey` in layout 1, and adds them up
  grouped by `dims` sorted on the server, which brings both layouts together. That cost the every-minute run about a
  third more time at 30,000 commands a day (80 to 110 ms on a local server) while it carried every group of its window
  up to hours; it now carries up only the groups whose minutes changed.
- The job writes a document only when it differs from what is stored, field by field and in order, so a layout 1
  document that a recompute covers counts as changed and is written in layout 2, once.
- Dimensions that are `null` stay. Leaving them out saved 0.2% on the same day, and would have changed `_id`s, which
  can't be rewritten in one step.

The same day now takes 287 bytes per hourly document and the same indexes: 52% less for hours than at first, and 37%
less than with only the end of each histogram left off, for hours as for the three rollup collections together. Hourly
rollups come to about 215 MB after 13 months.

`LAYOUT_VERSION` now covers what documents hold as well as indexes. A start that finds the database at an older layout
upgrades its rollups with update pipelines: the server works each document out from what it holds at that moment, so a
recompute landing alongside is never undone. It goes 1,000 documents an update, in `_id` order, holding a lease
(`rollup_layout`) so that the processes of a bot starting together don't all do it; the others start as usual. Thirteen
months of that bot's hourly rollups, 600,000 documents, took 13 to 21 seconds and 1,200 commands on a local server.
The version is recorded once every rollup is upgraded, so an upgrade cut off partway is finished by the next start, or
by the hourly job once its holder's lease has run out. An upgraded document's fields come out in the order the job
writes them, so the job finds it unchanged. Every process makes the indexes before it looks for the lease: those that
don't upgrade go on to store keys, which only the unique index on a key's hash keeps from being stored twice.

Consequences:

- A new reader of a histogram puts `HIST_FROM_ZERO` before `HIST_SUMS`, and never reads `hist` by index.
- An older collector does not read layout 2: its percentiles from upgraded rollups are wrong, and as the job leader it
  would recompute the current hour and day without the minutes already upgraded. Every process of a bot, and a
  collector image on the same database, are updated together.
- A later layout change can take the same path: reads that take both layouts, an upgrade worked out by the server, the
  version recorded last.
