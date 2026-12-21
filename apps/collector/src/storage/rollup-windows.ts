import { RETENTION_DAYS } from './retention.js';

/*
 * Which minutes the every-minute rollup job recomputes, the same on every store: recent minutes on every run, and
 * older ones only when ingest marked them for an event that arrived late.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** An event older than this when it arrives marks its minute for the rollup job to recompute. */
export const LATE_MS = 2 * MINUTE;
/** Most late-event history one run recomputes; the rest stays marked for the next run. */
export const MAX_DIRTY_SPAN_MS = 6 * HOUR;
/** Every run recomputes at least this much recent history, whether or not anything was marked. */
const RECENT_MS = 5 * MINUTE;
/** A recent window never reaches further back than this; older history relies on the marks. */
const MAX_RECENT_MS = HOUR;

const floorTo = (ms: number, step: number) => Math.floor(ms / step) * step;

/**
 * The recent minutes a run recomputes, [from, end): back to before the previous run started (`since`), less
 * {@link LATE_MS}, so an event that wasn't marked late is always inside some run's window, even when runs fall behind.
 */
export function recentWindow(now: Date, since: Date | undefined): { from: number; end: number } {
  const end = floorTo(now.getTime(), MINUTE) + MINUTE;
  const sinceFrom = since ? floorTo(since.getTime() - LATE_MS, MINUTE) : end;
  return { from: Math.max(end - MAX_RECENT_MS, Math.min(end - RECENT_MS, sinceFrom)), end };
}

/**
 * The first day whose minute rollups are all kept: they are kept `RETENTION_DAYS.rollup_1m` days, today included, so
 * hours and days from then on are recomputed from minutes, and older ones from single events.
 */
export function minuteRollupFloor(now: Date): number {
  return floorTo(now.getTime(), DAY) - (RETENTION_DAYS.rollup_1m - 1) * DAY;
}

/** Windows that overlap or touch, joined; in time order. */
export function mergeWindows(windows: [number, number][]): [number, number][] {
  const sorted = [...windows].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}
