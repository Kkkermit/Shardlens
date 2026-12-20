/** A command run in a server, for the server's first and last command time. */
export interface CommandRun {
  guild: string;
  ts: Date;
}

const MINUTE = 60_000;
const key = (appId: string, guild: string) => `${appId}\0${guild}`;

/**
 * Which servers' command activity a batch has to write. Both engines keep a server's first and last command time, read
 * only to sort servers by activity and to find those idle for 30 days, so a minute's precision is plenty: a process
 * writes a server's activity once a minute it ran commands, not once per batch.
 */
export class ServerActivity {
  /** The newest minute this process has written for each server. */
  readonly #written = new Map<string, number>();

  /** The runs of the servers whose newest run here falls in a minute not written yet. */
  due(appId: string, runs: readonly CommandRun[]): CommandRun[] {
    const newest = new Map<string, number>();
    for (const { guild, ts } of runs) {
      newest.set(guild, Math.max(newest.get(guild) ?? 0, Math.floor(ts.getTime() / MINUTE)));
    }
    return runs.filter(({ guild }) => (this.#written.get(key(appId, guild)) ?? -1) < (newest.get(guild) ?? 0));
  }

  /** Once `runs` (from {@link due}) are stored. */
  written(appId: string, runs: readonly CommandRun[]): void {
    // A server per entry: bounded all the same, for a bot in more servers than any is.
    if (this.#written.size >= 200_000) this.#written.clear();
    for (const { guild, ts } of runs) {
      const k = key(appId, guild);
      this.#written.set(k, Math.max(this.#written.get(k) ?? -1, Math.floor(ts.getTime() / MINUTE)));
    }
  }
}
