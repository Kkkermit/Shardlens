# 0023. Send REST calls and SDK health to the collector once a minute

- Status: Accepted
- Date: 2026-12-20

## Context

The SDK sent two things on every flush (every 5 seconds by default), whatever the bot was doing:

- **A REST window**: the REST calls since the last flush, by method, route and status, with latency histograms. The
  collector stores a row (or a MongoDB document) per method, route and status of every window, plus one for the
  invalid-request counts. A bot calling 7 routes wrote about 84 rows a minute for them.
- **An `sdk_health` snapshot** in every batch. The collector keeps only each process's latest, so that was an upsert
  per batch: 12 a minute.

A profiler run of a bot on MongoDB at 60 commands a minute showed these two as a large share of its writes. Every
chart, rollup and alert reads REST calls by the minute at the finest, and the dashboard shows SDK health as "last
seen", so neither needs more than one write a minute.

## Decision

**REST calls go to the collector once a minute.** The discord.js adapter counts calls in a window per UTC minute. A
window ends when its minute does: the first call of a later minute closes it first, so a window never spans two
minutes, and it is stamped with its minute's last millisecond (`windowMs` is the time it covered). A timer set afresh
each minute, 250 ms after the minute ends, queues the windows of the minutes that have ended. `flush()` and
`shutdown()` also send the current minute's calls so far.

**Exporters keep their cadence.** Prometheus and OpenTelemetry scrape counters every few seconds, and counters that
move once a minute make `rate()` over a short range jump between zero and a spike. When exporters are configured the
adapter keeps a second window, drained at every flush interval and given to the exporters only, and the minute windows
go to the collector only, so no call is counted twice. `ShardlensClient.enqueue` takes
`{ to: 'collector' | 'exporters' }` for this.

**SDK health goes with the first batch, then once a minute.** Core attaches a snapshot to a batch when none has been
accepted in the last 60 seconds, when the SDK is shutting down (so the last batch has one), or when a kind of problem
the last accepted snapshot didn't show appears: a drop reason, a first failed send, an internal error's name. More of
a problem already shown waits for the minute, or a collector that rejects one kind of event in every batch would bring
back a write per batch. Queue depth is left out of the rule: it moves with every event and between the batches of one
flush, and a backlog that matters ends in drops or failed sends. A snapshot counts as sent only once the collector has
accepted its batch. The rule is in core, so `@shardlens/http` follows it too, request by request on serverless runtimes.

## Consequences

- About 12 times fewer REST rows and invalid-request rows, and one SDK health write a minute instead of twelve, per
  process. Charts show the same numbers.
- REST numbers reach the collector up to about a minute and a flush interval later than before. The invalid-request
  alert reads the last 10 minutes and its windows are at least a minute, so it fires at most a minute later.
- "Last seen" for a process can be about a minute old while it runs.
- A window can hold more rows than a 5-second one did. The wire limit of 2,000 rows per window, with calls past it
  counted under `(other)`, still applies.
