/**
 * What one of the routes the SDK calls answers: sent by Fastify, or returned by the collector's `fetch` in a bot that
 * serves no dashboard (`sdk-api/fetch.ts`). Both send `body` as JSON.
 */
export interface Answer {
  status: number;
  headers?: Record<string, string> | undefined;
  body: unknown;
}

/** The largest body a route takes unless it sets its own (ingest does): Fastify's `bodyLimit`, in server.ts. */
export const BODY_LIMIT = 256 * 1024;
