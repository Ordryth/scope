import { z } from 'zod';
import type { FastifyInstance } from 'fastify';

const errorResponse = z.object({ error: z.string() });

/** Return a validated public error message and log internal failures. */
export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(errorResponse.parse({ error: 'Route not found' })));
  app.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send(errorResponse.parse({ error: 'Invalid request' }));
    }
    request.log.error({ err: error }, 'Request failed');
    return reply.code(500).send(errorResponse.parse({ error: 'Internal server error' }));
  });
}
