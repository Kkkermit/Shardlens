import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppStateCache } from '../ingest/app-state.js';
import { INGEST_BODY_LIMIT, ingestHandler } from '../sdk-api/ingest.js';
import { bearerToken, type KeyAuth } from '../security/auth.js';
import type { Deps } from '../server.js';

/** `POST /v1/ingest`: SDK batches. */
export async function ingestRoutes(app: FastifyInstance, deps: Deps, appState: AppStateCache): Promise<void> {
  const ingest = ingestHandler(deps, appState);

  // This route reads the raw (usually gzipped) body itself, so the default JSON parser is replaced here only.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: INGEST_BODY_LIMIT },
    (_req, body, done) => done(null, body),
  );

  const authenticated = new WeakMap<FastifyRequest, KeyAuth>();

  app.post(
    '/v1/ingest',
    {
      config: { rateLimit: { max: 3_000, timeWindow: '1 minute' } },
      // Checked before the body is read, so a caller without a key can't make the collector buffer anything.
      preParsing: async (req, reply) => {
        const auth = await deps.keys.verify(bearerToken(req), 'ingest');
        if (auth) authenticated.set(req, auth);
        else await reply.code(401).send({ error: 'unauthorized' });
      },
    },
    async (req, reply) => {
      const auth = authenticated.get(req);
      if (!auth) return reply.code(401).send({ error: 'unauthorized' });
      const answer = await ingest(auth, {
        body: req.body as Buffer,
        contentEncoding: req.headers['content-encoding'],
        log: req.log,
      });
      return reply
        .code(answer.status)
        .headers(answer.headers ?? {})
        .send(answer.body);
    },
  );
}
