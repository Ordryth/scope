import rateLimit, { normalizeIP } from '@fastify/rate-limit';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';

export function registerRequestLimits(app: FastifyInstance, redis?: Redis) {
  const trustGateway = process.env.SCOPE_TRUST_GATEWAY_CLIENT_IP === 'true';
  return app.register(rateLimit, {
    global: false,
    redis,
    nameSpace: 'scope:http-rate:',
    timeWindow: '1 minute',
    keyGenerator(request) {
      // The private hosted stack configures API Gateway to overwrite this header.
      const client = trustGateway && request.headers['x-scope-client-ip'];
      return normalizeIP(typeof client === 'string' && isIP(client) ? client : request.ip, 64);
    },
  });
}
