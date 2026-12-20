const DAY = 86_400_000;
/** About 150 bytes each: a few megabytes at most, and a few hundred kilobytes for a bot with a few hundred users a day. */
const MAX_KEYS = 20_000;

/**
 * The unique-user documents this process has stored, by key. The same people run commands all day, and an upsert of a
 * document that is there already still counts against a hosted database's operations: with this, a user costs one
 * write per scope a day, not one per command.
 *
 * Forgotten at each UTC midnight and on an erase, so a user erased here is counted again from their next command. A
 * process that didn't do the erase may skip that user's documents for the rest of the day: they count again from the
 * next.
 */
export class StoredUniques {
  readonly #keys = new Set<string>();
  #day = -1;

  /** The keys not stored by this process yet. */
  fresh(keys: Iterable<string>, now: Date): string[] {
    this.#turnOfDay(now);
    return [...keys].filter((key) => !this.#keys.has(key));
  }

  /** Once the documents of `keys` are stored. Past the cap, the keys stored longest ago go first. */
  stored(keys: readonly string[], now: Date): void {
    this.#turnOfDay(now);
    for (const key of keys) {
      const oldest = this.#keys.size >= MAX_KEYS ? this.#keys.values().next() : undefined;
      if (oldest && !oldest.done) this.#keys.delete(oldest.value);
      this.#keys.add(key);
    }
  }

  forget(): void {
    this.#keys.clear();
  }

  #turnOfDay(now: Date): void {
    const day = Math.floor(now.getTime() / DAY);
    if (day === this.#day) return;
    this.#day = day;
    this.#keys.clear();
  }
}
