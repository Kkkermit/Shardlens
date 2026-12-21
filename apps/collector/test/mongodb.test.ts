import { describe, expect, it } from 'vitest';
import { dimsKey, rollupId } from '../src/storage/mongodb/collections.js';
import { databaseName } from '../src/storage/mongodb/connect.js';
import { rollupDoc } from '../src/storage/mongodb/rollups.js';

describe('MongoDB storage helpers', () => {
  it('uses the database the URL names, or shardlens', () => {
    expect(databaseName('mongodb://localhost:27017')).toBe('shardlens');
    expect(databaseName('mongodb://localhost:27017/')).toBe('shardlens');
    expect(databaseName('mongodb://user:pw@a:27017,b:27017/mybot?replicaSet=rs0')).toBe('mybot');
    expect(databaseName('mongodb+srv://user:pw@cluster0.example.mongodb.net/bot%20db?retryWrites=true')).toBe('bot db');
  });

  it('keys dimensions the same whatever order they were built in', () => {
    expect(dimsKey({ command: 'ping', kind: 1, outcome: 0 })).toBe(dimsKey({ outcome: 0, kind: 1, command: 'ping' }));
    expect(dimsKey({ command: 'ping' })).not.toBe(dimsKey({ command: 'pong' }));
    expect(dimsKey({})).toBe('{}');
  });

  it('gives each rollup document one ID per app, metric, bucket and dimensions', () => {
    const bucket = new Date('2026-11-24T10:00:00Z');
    const a = rollupId('1', 'interactions', bucket, '{}');
    expect(a.buffer).toEqual(rollupId('1', 'interactions', new Date(bucket), '{}').buffer);
    expect(a.buffer).not.toEqual(rollupId('2', 'interactions', bucket, '{}').buffer);
    expect(a.buffer).not.toEqual(rollupId('1', 'interactions', new Date(bucket.getTime() + 60_000), '{}').buffer);
  });

  it("keeps each rollup's ID from layout 1, dimensions that are null included, so an upgrade rewrites it in place", () => {
    const dims = { sub: null, kind: 1, command: 'ping' };
    expect(dimsKey(dims)).toBe('{"command":"ping","kind":1,"sub":null}');
    const doc = rollupDoc('1', 'interactions', new Date('2026-11-24T10:00:00Z'), dims, {
      count: 1,
      sum: 0,
      min: null,
      max: null,
      hist: null,
    });
    expect(doc._id.toString('hex')).toBe('247f0a31d40d68d5bfafbb5232cd07951f01d4ce19e06b4f4c8ac644e62c4644');
    expect(Object.keys(doc.dims)).toEqual(['command', 'kind', 'sub']);
    expect(doc).not.toHaveProperty('dimsKey');
  });

  it('stores a histogram from its first bucket with a count to its last, and none when every bucket is empty', () => {
    const stored = (counts: Record<number, number> | null) => {
      const hist = counts && Array.from({ length: 40 }, (_, b) => counts[b] ?? 0);
      const doc = rollupDoc('1', 'interactions', new Date(0), {}, { count: 1, sum: 0, min: null, max: null, hist });
      return { h0: doc.h0, hist: doc.hist };
    };
    expect(stored({ 17: 2, 19: 1 })).toEqual({ h0: 17, hist: [2, 0, 1] });
    expect(stored({ 0: 1, 39: 3 })).toEqual({ h0: undefined, hist: [1, ...new Array(38).fill(0), 3] });
    expect(stored({ 39: 1 })).toEqual({ h0: 39, hist: [1] });
    expect(stored({})).toEqual({ h0: undefined, hist: undefined });
    expect(stored(null)).toEqual({ h0: undefined, hist: undefined });
    // A bucket is int4 on PostgreSQL, which keeps a full one at the maximum.
    expect(stored({ 5: 2 ** 40 })).toEqual({ h0: 5, hist: [2 ** 31 - 1] });
  });
});
