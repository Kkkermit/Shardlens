import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { MAX_DECOMPRESSED_BYTES } from '@shardlens/schema';

const gunzipAsync = promisify(gunzip);

/** Gunzips off the event loop. Rejects with a `RangeError` past `MAX_DECOMPRESSED_BYTES` (the gzip-bomb guard). */
export function gunzipBounded(body: Buffer): Promise<Buffer> {
  return gunzipAsync(body, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
}
