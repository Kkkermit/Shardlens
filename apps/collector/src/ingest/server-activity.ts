/** A command run in a server, for the server's first and last command time. */
export interface CommandRun {
  guild: string;
  ts: Date;
}

const MINUTE = 60_000;
const key = (appId: string, guild: string) => `${appId}\0${guild}`;
const minuteOf = (ts: Date) => Math.floor(ts.getTime() / MINUTE);

/**
 * Which servers' command activity a batch has to write. Both engines keep a server's first and last command time, read
 * to sort servers by activity, to find those idle for 30 days and to count those that ran a command within a day of
 * adding the bot, so a minute's precision is plenty: a process writes a server's activity once for each minute that
 * can move one of the two, not once per batch.
 */
export class ServerActivity {
  /** The earliest and the latest minute this process has written for each server. */
  readonly #written = new Map<string, [number, number]>();

  /**
   * The runs of the servers with a run outside the minutes written already: later, or earlier, as in a batch sent again
   * late, which can still move the first command time.
   */
  due(appId: string, runs: readonly CommandRun[]): CommandRun[] {
    const due = new Set<string>();
    for (const { guild, ts } of runs) {
      const span = this.#written.get(key(appId, guild));
      const minute = minuteOf(ts);
      if (!span || minute < span[0] || minute > span[1]) due.add(guild);
    }
    return runs.filter(({ guild }) => due.has(guild));
  }

  /** Once `runs` (from {@link due}) are stored. */
  written(appId: string, runs: readonly CommandRun[]): void {
    // A server per entry: bounded all the same, for a bot in more servers than any is.
    if (this.#written.size >= 200_000) this.#written.clear();
    for (const { guild, ts } of runs) {
      const k = key(appId, guild);
      const minute = minuteOf(ts);
      const span = this.#written.get(k);
      if (span) {
        span[0] = Math.min(span[0], minute);
        span[1] = Math.max(span[1], minute);
      } else {
        this.#written.set(k, [minute, minute]);
      }
    }
  }
}
