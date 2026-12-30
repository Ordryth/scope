import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { ApiError, errorStatus } from '@scope/shared';

const envelope = z.object({ error: z.object({ code: z.string(), message: z.string(), details: z.record(z.string(), z.unknown()) }) });

/** Translate application, database constraint and HTTP parsing failures. */
export function registerErrors(app: FastifyInstance) {
  app.setNotFoundHandler(() => { throw new ApiError('NOT_FOUND', 'Route not found'); });
  app.setErrorHandler((err, request, reply) => {
    const cause = err as { code?: string; cause?: { code?: string }; statusCode?: number };
    let error: ApiError;
    if (err instanceof ApiError) error = err;
    else if (cause.code === '23505' || cause.cause?.code === '23505') error = new ApiError('CONFLICT', 'Resource already exists');
    else if (cause.statusCode === 429) error = new ApiError('RATE_LIMITED', 'Too many requests');
    else if (cause.statusCode && cause.statusCode >= 400 && cause.statusCode < 500) error = new ApiError('BAD_REQUEST', 'Invalid request');
    else {
      request.log.error({ name: err instanceof Error ? err.name : 'Error' }, 'Request failed');
      error = new ApiError('INTERNAL_ERROR', 'Internal server error');
    }
    if (error.code === 'UNAUTHORIZED') reply.header('WWW-Authenticate', 'Bearer');
    return reply.code(errorStatus[error.code]).send(envelope.parse({ error: { code: error.code, message: error.message, details: error.details } }));
  });
}
