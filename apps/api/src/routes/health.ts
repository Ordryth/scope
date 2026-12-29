import { z } from 'zod';
import type { FastifyInstance } from 'fastify';

const querySchema = z.object({}).strict();
const liveResponse = z.object({ status: z.literal('ok'), version: z.literal('0.1.0') });
const readyResponse = z.object({ status: z.literal('ready') });
const unavailableResponse = z.object({ status: z.literal('unavailable') });

/** Register the process liveness and dependency readiness probes. */
export function registerHealth(app: FastifyInstance, ready: () => Promise<void>) {
  app.setValidatorCompiler(({ schema }) => data => {
    const result = (schema as z.ZodTypeAny).safeParse(data);
    return result.success ? { value: result.data } : { error: result.error };
  });
  app.setSerializerCompiler(({ schema }) => data =>
    JSON.stringify((schema as z.ZodTypeAny).parse(data)));

  app.get('/health', {
    schema: { querystring: querySchema, response: { 200: liveResponse } },
  }, async () => ({ status: 'ok', version: '0.1.0' }));

  app.get('/ready', {
    schema: { querystring: querySchema, response: { 200: readyResponse, 503: unavailableResponse } },
  }, async (_request, reply) => {
    try {
      await ready();
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
}
