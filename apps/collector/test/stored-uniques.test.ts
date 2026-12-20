import { describe, expect, it } from 'vitest';
import { StoredUniques } from '../src/ingest/stored-uniques.js';

const NOW = new Date(Date.UTC(2026, 11, 20, 12, 0, 0));
const later = (ms: number) => new Date(NOW.getTime() + ms);

describe('StoredUniques', () => {
  it('leaves out the keys stored already, and only once they are stored', () => {
    const stored = new StoredUniques();
    expect(stored.fresh(['a', 'b'], NOW)).toEqual(['a', 'b']);
    expect(stored.fresh(['a', 'b'], NOW)).toEqual(['a', 'b']);
    stored.stored(['a'], NOW);
    expect(stored.fresh(['a', 'b', 'c'], later(60_000))).toEqual(['b', 'c']);
  });

  it('forgets everything at UTC midnight and on an erase', () => {
    const stored = new StoredUniques();
    stored.stored(['a'], NOW);
    expect(stored.fresh(['a'], new Date(Date.UTC(2026, 11, 20, 23, 59, 59)))).toEqual([]);
    expect(stored.fresh(['a'], new Date(Date.UTC(2026, 11, 21, 0, 0, 1)))).toEqual(['a']);

    stored.stored(['a'], NOW);
    stored.forget();
    expect(stored.fresh(['a'], NOW)).toEqual(['a']);
  });

  it('forgets the keys stored longest ago rather than grow past its cap', () => {
    const stored = new StoredUniques();
    const keys = Array.from({ length: 20_000 }, (_, i) => `k${i}`);
    stored.stored(keys, NOW);
    expect(stored.fresh(['k0', 'k19999'], NOW)).toEqual([]);
    stored.stored(['one more', 'and another'], NOW);
    expect(stored.fresh(['k0', 'k1', 'k2', 'k19999', 'one more'], NOW)).toEqual(['k0', 'k1']);
  });
});
