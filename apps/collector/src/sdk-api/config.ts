import type { KeyAuth } from '../security/auth.js';
import type { Deps } from '../server.js';
import { activeSalts } from '../storage/salts.js';
import type { Answer } from './answer.js';

/** `GET /v1/config` for an ingest key: the app's mode, sampling, and the salts the SDK hashes users with. */
export async function sdkConfig(deps: Deps, auth: KeyAuth): Promise<Answer> {
  const a = await deps.store.apps.get(auth.appId);
  if (!a) return { status: 404, body: { error: 'unknown_app' } };
  const sampling = await deps.store.settings.get(auth.appId, 'sampling');
  const salts = await activeSalts(deps.store, auth.appId, a.saltPeriod);
  return {
    status: 200,
    headers: { 'cache-control': 'no-store' },
    body: {
      v: 1,
      appId: auth.appId,
      mode: a.mode,
      saltPeriod: a.saltPeriod,
      salts: salts.map((s) => ({ period: s.period, salt: s.secret.toString('base64url') })),
      sampling: sampling ?? {},
      serverTime: new Date(deps.store.now()).toISOString(),
    },
  };
}
