-- UTC days whose daily rollups a rollup run left behind the minutes and hours they come from. Most runs leave today's
-- for a run that refreshes days, every 15 minutes; that run recomputes each day listed here, then removes it, so a
-- collector that stops in between leaves no day short for good.
CREATE TABLE rollup_days_behind (
  day timestamptz PRIMARY KEY
);
