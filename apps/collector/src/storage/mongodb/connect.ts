import { type Db, MongoClient } from 'mongodb';
import { ServerClock } from './clock.js';
import { type Collections, collections } from './collections.js';

/** A connected client, its database, the collections MongoStore keeps there and the server's clock. */
export interface Mongo {
  client: MongoClient;
  db: Db;
  c: Collections;
  clock: ServerClock;
}

/** A MongoDB connection string, as opposed to PostgreSQL's. */
export const MONGODB_URL = /^mongodb(?:\+srv)?:\/\//i;

/**
 * The database a `mongodb://` or `mongodb+srv://` URL names (`mongodb://host/mydb`), or `shardlens`. Parsed by hand:
 * a URL with several hosts (`mongodb://a:27017,b:27017/mydb`) is not a WHATWG URL.
 */
export function databaseName(url: string): string {
  const named = /^mongodb(?:\+srv)?:\/\/[^/?]*\/([^?]*)/i.exec(url)?.[1];
  return named ? decodeURIComponent(named) : 'shardlens';
}

/** Connects, failing within 10 seconds when no server answers. The caller closes `client`. */
export async function openMongo(
  url: string,
  appName = 'shardlens-collector',
  opts: { maxPoolSize?: number | undefined; database?: string | undefined } = {},
): Promise<Mongo> {
  // Settings in the connection string are the owner's choice and stay.
  const set = (name: string) => new RegExp(`[?&]${name}=`, 'i').test(url);
  const pool = opts.maxPoolSize !== undefined && !set('maxPoolSize') ? { maxPoolSize: opts.maxPoolSize } : {};
  // The driver keeps every connection it opened, and each holds about a megabyte on the server: one idle for a
  // minute is closed, so a process keeps only the few its writes use.
  const idle = set('maxIdleTimeMS') ? {} : { maxIdleTimeMS: 60_000 };
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000, appName, ...pool, ...idle });
  await client.connect();
  return mongoOn(client, client.db(opts.database ?? databaseName(url)));
}

/** What MongoStore works on, for a client connected already. */
export function mongoOn(client: MongoClient, db: Db): Mongo {
  return { client, db, c: collections(db), clock: new ServerClock(db) };
}
