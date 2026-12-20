import { type Collections, ensureIndexes, LAYOUT_VERSION } from './collections.js';
import type { Mongo } from './connect.js';
import { isDuplicateKey } from './duplicate-key.js';
import { compareIds } from './ids.js';

const MARKER = 'index_layout';

/**
 * Creates the indexes unless the database already has them for this layout ({@link LAYOUT_VERSION}): one read when
 * nothing changed, where every process of a sharded bot starts at once against a database with an operations limit.
 */
export async function prepareIndexes({ db, c }: Mongo): Promise<void> {
  const made = await c.counters.findOne({ _id: MARKER });
  if (made && made.n >= LAYOUT_VERSION) return;
  try {
    await ensureIndexes(db);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    await dropKeyCopies(c);
    await ensureIndexes(db);
  }
  await c.counters.updateOne({ _id: MARKER }, { $max: { n: LAYOUT_VERSION } }, { upsert: true });
}

/**
 * Collector 1.3.0 stored keys before the unique index on their hash existed, so processes of a bot that started
 * together on a new database could store one key twice, and the index then failed at every start. One copy of each is
 * kept: the oldest of those not revoked, so a key works exactly when it did.
 */
async function dropKeyCopies(c: Collections): Promise<void> {
  const copies = await c.apiKeys
    .aggregate<{ keys: { id: string; revoked: boolean }[] }>([
      { $group: { _id: '$sha256', keys: { $push: { id: '$_id', revoked: { $gt: ['$revokedAt', null] } } } } },
      { $match: { 'keys.1': { $exists: true } } },
    ])
    .toArray();
  for (const { keys } of copies) {
    keys.sort((a, b) => Number(a.revoked) - Number(b.revoked) || compareIds(a.id, b.id));
    await c.apiKeys.deleteMany({ _id: { $in: keys.slice(1).map((k) => k.id) } });
  }
}
