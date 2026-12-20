import { Snowflake } from '@shardlens/schema';
import { z } from 'zod';
import { parseUserHash } from '../ingest/codes.js';
import { auditCipher } from '../security/crypto.js';
import { hmacUser } from '../security/userhash.js';
import type { Deps } from '../server.js';
import type { Store } from '../storage/store.js';
import type { Answer } from './answer.js';

export const EraseBody = z
  .object({
    userHashes: z
      .array(z.string().regex(/^h1:[0-9A-Za-z-]+:[0-9a-f]{32}$/))
      .max(8)
      .default([]),
    userId: Snowflake.optional(),
  })
  .strict();

/** `null` for a value this key can't read (written under another audit key). */
export function decryptOrNull(cipher: ReturnType<typeof auditCipher> | undefined, blob: Buffer | null): string | null {
  if (!blob || !cipher) return null;
  try {
    return cipher.decrypt(blob);
  } catch {
    return null;
  }
}

export async function appMode(store: Store, appId: string): Promise<string | undefined> {
  return (await store.apps.get(appId))?.mode;
}

/** Who is reading audit data: a person signed in with Discord, or a backend holding an activity key. */
export interface Viewer {
  userId: string | null;
  keyId?: string | null;
}

export async function logAccess(store: Store, appId: string, viewer: Viewer, action: string, details: object) {
  await store.privacy.logAccess({
    appId,
    viewerUserId: viewer.userId ?? '0',
    viewerKeyId: viewer.keyId ?? null,
    action,
    details,
  });
}

/**
 * Deletes everything stored for a user: raw rows by hash (current and previous salt period), unique-user rows, and in
 * audit mode the encrypted activity log and install records. Aggregate counts already rolled up stay (they are
 * anonymous). Returns the number of rows removed.
 */
async function eraseUser(
  deps: Deps,
  appId: string,
  input: { hashes: Buffer[]; userId?: string | undefined },
): Promise<number> {
  const { store } = deps;
  const hashes = [...input.hashes];
  if (input.userId) {
    // Hash the ID with every live salt, so an exact-ID erase covers all periods still linkable.
    for (const secret of await store.salts.liveSecrets(appId)) hashes.push(hmacUser(secret, input.userId));
  }
  let erased = 0;
  if (hashes.length > 0) {
    erased += await store.privacy.eraseHashes(appId, hashes);
    // The ClickHouse and sink copies too. If one fails the request fails, so the caller retries (deletes are
    // idempotent). Copies aren't added to `erased`, which counts the collector's own rows.
    await deps.analytics?.erase(appId, hashes);
    await deps.sink?.erase(appId, hashes);
  }
  if (input.userId && deps.config.auditKey) {
    const cipher = auditCipher(deps.config.auditKey);
    erased += await store.privacy.eraseActivity(appId, cipher.lookupHash(input.userId));
    for (const w of await store.privacy.installers(appId)) {
      if (decryptOrNull(cipher, w.actor) === input.userId) {
        await store.privacy.forgetInstaller(w.id, w.ts);
        erased++;
      }
    }
  }
  return erased;
}

/** Who asks for an erasure: the SDK, by its ingest key, or an admin signed in to the dashboard. */
export type Eraser = { appId: string; via: 'sdk' } | { appId: string; via: 'dashboard'; userId: string };

/** `POST /v1/privacy/erase` once its body is checked and its caller known. */
export async function erase(deps: Deps, body: z.output<typeof EraseBody>, by: Eraser): Promise<Answer> {
  // From the SDK, a raw ID is accepted only in audit mode (it is already stored, encrypted, there).
  if (by.via === 'sdk' && body.userId && (await appMode(deps.store, by.appId)) !== 'audit') {
    return { status: 400, body: { error: 'raw_id_only_in_audit_mode' } };
  }
  const hashes = body.userHashes.map((h) => parseUserHash(h)?.bytes).filter((b): b is Buffer => b !== undefined);
  if (hashes.length === 0 && !body.userId) return { status: 400, body: { error: 'nothing_to_erase' } };
  const erased = await eraseUser(deps, by.appId, { hashes, userId: body.userId });
  await logAccess(deps.store, by.appId, { userId: by.via === 'sdk' ? null : by.userId }, 'erase', {
    via: by.via,
    erased,
    byId: Boolean(body.userId),
  });
  return { status: 200, body: { erased } };
}
