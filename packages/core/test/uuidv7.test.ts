import { describe, expect, it } from 'vitest';
import { uuidv7, uuidv7Timestamp } from '../src/index.js';

describe('uuidv7', () => {
  it('formats an RFC 9562 version 7, variant 10 UUID', () => {
    const id = uuidv7();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('encodes the timestamp so IDs sort by time', () => {
    const t = Date.UTC(2026, 10, 13, 16, 42, 1, 234);
    expect(uuidv7Timestamp(uuidv7(t))).toBe(t);
    expect(uuidv7(t) < uuidv7(t + 1)).toBe(true);
  });

  it('is unique across many calls in the same millisecond', () => {
    const t = Date.now();
    const ids = new Set(Array.from({ length: 10_000 }, () => uuidv7(t)));
    expect(ids.size).toBe(10_000);
  });
});
