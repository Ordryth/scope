import type { FastifyInstance } from 'fastify';
import rateLimit, { normalizeIP } from '@fastify/rate-limit';
import { isIP } from 'node:net';
import type { Redis } from 'ioredis';
import type { AwsProvider } from '../services/aws-provider.js';
import { organizations, users, type Database } from '@scope/db';
import { and, eq } from 'drizzle-orm';
import { authorize } from '../middleware/auth.js';
import type { createJobQueue } from '@scope/queue';
import { registerDeployments } from './deployments.js';
import { registerConnections } from './connections.js';
import { registerGpuPreferences } from './gpu-preferences.js';
import { registerGpuRouting } from './gpu-routing.js';
import { registerIdentity } from './identity.js';
import { registerJobs } from './jobs.js';
import { registerPricing } from './pricing.js';
import { registerUsage } from './usage.js';
import { registerDashboard } from './dashboard.js';
import type { Market } from '../market/config.js';

export interface Services { db: Database; queue: ReturnType<typeof createJobQueue>; rateLimitRedis?: Redis; aws?: AwsProvider; market?: Market }

/** Register versioned endpoints under the caller's Fastify prefix. */
export async function registerRoutes(app: FastifyInstance, services: Services) {
  const trustGateway = process.env.SCOPE_TRUST_GATEWAY_CLIENT_IP === 'true';
  await app.register(rateLimit, {
    global: false,
    redis: services.rateLimitRedis,
    nameSpace: 'scope:http-rate:',
    timeWindow: '1 minute',
    keyGenerator(request) {
      // Only enable this in the private stack where API Gateway overwrites the header.
      const client = trustGateway && request.headers['x-scope-client-ip'];
      return normalizeIP(typeof client === 'string' && isIP(client) ? client : request.ip, 64);
    },
  });
  app.decorateRequest('orgId', '');
  app.decorateRequest('apiKeyId', '');
  app.decorateRequest('apiKeyName', '');
  app.decorateRequest('userId', null);
  app.get('/me', { onRequest: authorize(services.db, null) }, async request => {
    const [org] = await services.db.select({ name: organizations.name }).from(organizations)
      .where(eq(organizations.id, request.orgId));
    const [user] = request.userId ? await services.db.select({ email: users.email, role: users.role }).from(users)
      .where(and(eq(users.id, request.userId), eq(users.orgId, request.orgId))) : [];
    return { org: { id: 'org_' + request.orgId, name: org!.name }, user: user ?? null, key: request.apiKeyName,
      ecrRepository: services.aws?.config.repository ?? null };
  });
  registerConnections(app, services.db);
  registerIdentity(app,services.db);
  registerDeployments(app, services.db);
  registerJobs(app, services.db, services.queue, services.aws, services.market);
  registerPricing(app, services.db, services.aws, services.market);
  registerUsage(app, services.db);
  registerGpuPreferences(app, services.db);
  registerGpuRouting(app, services.db);
  registerDashboard(app, services.db);
}
