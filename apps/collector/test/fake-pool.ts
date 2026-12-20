import { EventEmitter } from 'node:events';

/** A pool connection that answers every query with `rows` and records how it was released. */
export function fakeClient(rows: object[] = []) {
  const released: unknown[] = [];
  const client = Object.assign(new EventEmitter(), {
    query: async () => ({ rows, rowCount: rows.length }),
    release: (broken?: boolean) => void released.push(broken ?? false),
  });
  return { client, released };
}
