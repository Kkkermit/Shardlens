import { ensureIndexes, LAYOUT_VERSION } from './collections.js';
import type { Mongo } from './connect.js';
import { upgradeRollups } from './rollup-upgrade.js';

const MARKER = 'index_layout';

/**
 * Brings the database to this layout ({@link LAYOUT_VERSION}) unless it is there already: one read when nothing
 * changed, where every process of a sharded bot starts at once against a database with an operations limit. The
 * indexes are made, documents of an older layout upgraded, and the version recorded only once both are done, so a
 * start or hourly job after an upgrade that was cut off finishes it.
 */
export async function prepareLayout(m: Mongo): Promise<void> {
  const { db, c } = m;
  const made = await c.counters.findOne({ _id: MARKER });
  if (made && made.n >= LAYOUT_VERSION) return;
  await ensureIndexes(db);
  if (!(await upgradeRollups(m))) return;
  await c.counters.updateOne({ _id: MARKER }, { $max: { n: LAYOUT_VERSION } }, { upsert: true });
}
