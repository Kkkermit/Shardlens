import { type Collections, ensureIndexes } from './collections.js';
import type { Mongo } from './connect.js';
import { isDuplicateKey } from './duplicate-key.js';
import { compareIds } from './ids.js';

/**
 * Creates every collection's indexes (`layout.ts` does it once per layout). A database holding copies of one key gets
 * all but one of each removed first: the unique index on a key's hash can't be built over them.
 */
export async function makeIndexes({ db, c }: Mongo): Promise<void> {
  try {
    await ensureIndexes(db);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    await dropKeyCopies(c);
    await ensureIndexes(db);
  }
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
