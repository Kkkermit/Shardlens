# 0026. Write only what changed, and let a quiet bot be quiet

- Status: Accepted
- Date: 2026-12-26

## Context

A bot in 85 servers, with its collector on its own MongoDB, single events kept 14 days and `refreshGuildCounts` on,
asked for about 76 operations and 47 writes a minute while nobody used it. Nearly all of it repeated what was stored:

- `refreshGuildCounts` started its next round as soon as one ended, so it fetched a server every two seconds for good.
  Each answer rewrote that server's record, changed or not. The calls themselves were REST windows to store and roll up
  every minute, so the rollup job never had the quiet minute it can skip (ADR 0022).
- Every REST window stored a record of refused requests, nearly always four zeros.
- The rollup job marked the five recent minutes and removed the marks again on every run.
- Each registered command was rewritten every hour, and on MongoDB every unique-user count every 15 minutes.
- Gauges were kept 30 days whatever the owner chose for single events, and had become the largest collection.

## Decision

- **A round of `refreshGuildCounts` starts at most once an hour.** It still fetches one server every two seconds. While
  it is on, a profile sent for any other reason carries the refreshed count too, so the two don't take turns.
- **A server's profile is written only when a field of it changed.** `updatedAt` moves with it, so it now says when the
  profile last changed, or the bot last joined or left. PostgreSQL's upsert compares the rows. MongoDB's update sets each field to what it was, which
  the server recognises and doesn't write.
- **A REST window stores a `rest_invalid` record only when a request was refused.** Whether the window is new, which the
  answer to the SDK says, is then told by its first `rest_calls` row.
- **Gauges are kept as long as single events, and at most 30 days.** An owner who chose fewer days chose to store less.
- **On MongoDB, a run marks a minute just before it changes it**, not every recent minute as it starts. A run that stops
  partway still leaves every minute it changed marked for the next one (ADR 0022), and a run that fails marks the rest
  too, so minutes it never got to aren't lost when runs keep failing. A run takes away only the marks it found or made:
  two can overlap when the job leader changes.
- **A command is written when it changed, and otherwise once a day** for its last time seen. MongoDB's unique-user
  counts are compared with what is stored first, as PostgreSQL's already were.
- **Shard pings sent apart from the other gauges go once a minute**, not every 30 seconds: a shard counts as down after
  two minutes without one.

## Consequences

- Between rounds the same idle bot now asks for 11 operations and 2 writes a minute (its shard's ping and the SDK's
  health), and three renewals of the job lease, counted as operations. It makes about 85 Discord calls
  an hour for its member counts instead of 1,800.
- A member count can be an hour old, or two when its call failed or the server was unavailable at its turn. In a process with more than 1,800 servers a round takes longer than the hour, and
  the next one follows at once, as before.
- The daily approximate server and user-install counts are gauges, so with fewer than 30 days of single events their
  history is shorter too.
- With pings a minute apart, a shard can show as down after a restart until its first ping, which waits for the first
  heartbeat, as was already so with the `mongodb` option's default of a minute. The "Shards not reporting" alert allows
  two minutes, whatever the rule's window.
