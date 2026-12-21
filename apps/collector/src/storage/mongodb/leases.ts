import type { Mongo } from './connect.js';
import { isDuplicateKey } from './duplicate-key.js';

/**
 * Takes the lease `_id` for `ms` unless another holder's has not run out yet, by the server's clock: the bot's
 * processes may run on hosts whose clocks disagree. Taking it again renews it. `true` when this holder has it now.
 */
export async function takeLease(m: Mongo, _id: string, holder: string, ms: number): Promise<boolean> {
  const takeable = { $or: [{ $eq: ['$holder', holder] }, { $lte: ['$expiresAt', '$$NOW'] }] };
  try {
    const lease = await m.c.leases.findOneAndUpdate(
      { _id },
      [
        {
          $set: {
            holder: { $cond: [takeable, { $literal: holder }, '$holder'] },
            expiresAt: { $cond: [takeable, { $add: ['$$NOW', ms] }, '$expiresAt'] },
          },
        },
      ],
      { upsert: true, returnDocument: 'after', projection: { holder: 1 } },
    );
    return lease?.holder === holder;
  } catch (error) {
    // Another process created the lease at the same moment.
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}
