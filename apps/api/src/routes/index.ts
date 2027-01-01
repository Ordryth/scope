import type { FastifyInstance } from 'fastify';
import { registerRequestLimits } from '../middleware/request-limits.js';
import type { Redis } from 'ioredis';
import type { AwsProvider } from '../services/aws-provider.js';
import { organizations, users, type Database } from '@scope/db';
import { and, eq, sql } from 'drizzle-orm';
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
import { registerDesktop } from './desktop/index.js';
import { registerRunpod } from './runpod.js';
import { registerAwsNotebooks } from './aws-notebooks.js';
import { registerMarketplace } from './marketplace.js';
import { registerSessions } from './sessions.js';
import { sshWorkstationHandlers } from './ssh-workstations.js';
import { registerTeam } from './team.js';
import { registerProviderConnections } from './provider-connections.js';
import { enforcePairedBudgets } from '../services/native-session-safety.js';
import type { Market } from '../market/config.js';

export interface Services { db: Database; queue: ReturnType<typeof createJobQueue>; rateLimitRedis?: Redis; aws?: AwsProvider; market?: Market }

/** Register versioned endpoints under the caller's Fastify prefix. */
export async function registerRoutes(app: FastifyInstance, services: Services) {
  await registerRequestLimits(app, services.rateLimitRedis);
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
  const runpod = registerRunpod(app, services.db);
  const aws = registerAwsNotebooks(app, services.db);
  registerDeployments(app, services.db);
  registerJobs(app, services.db, services.queue, services.aws, services.market);
  registerPricing(app, services.db, services.aws, services.market);
  registerUsage(app, services.db);
  registerGpuPreferences(app, services.db);
  registerGpuRouting(app, services.db);
  registerDashboard(app, services.db);
  const desktop = registerDesktop(app, services.db);
  const workstation = sshWorkstationHandlers(services.db);
  registerMarketplace(app, services.db, { runpod: runpod.start, aws: aws.start, desktop: desktop.start, workstation: workstation.start },
    undefined, async (userId, intent) => await runpod.replay(userId, intent) ?? await aws.replay(userId, intent));
  registerSessions(app, services.db, { runpod, aws, desktop, workstation });
  registerTeam(app, services.db);
  registerProviderConnections(app, services.db);
  if (process.env.SCOPE_API_BACKGROUND_TASKS === 'false' ||
      (process.env.NODE_ENV === 'test' && process.env.SCOPE_API_BACKGROUND_TASKS !== 'true')) return;
  const reconcile = async (inventory: boolean) => services.db.transaction(async tx => {
    const lock = inventory ? 3471962 : 3471961;
    const [lease] = await tx.execute(sql`select pg_try_advisory_xact_lock(${lock}::bigint) as acquired`);
    if (!lease?.acquired) return;
    if (inventory) await Promise.all([runpod.reconcileOrphans(), aws.reconcileOrphans()]);
    else await Promise.all([runpod.reconcile(), aws.reconcile(), enforcePairedBudgets(services.db)]);
  });
  let lifecycle: Promise<unknown> | undefined;
  let inventory: Promise<unknown> | undefined;
  const report = () => app.log.warn('GPU session reconciliation was deferred');
  const tick = () => { lifecycle ??= reconcile(false).catch(report).finally(() => { lifecycle = undefined; }); };
  const scan = () => { inventory ??= reconcile(true).catch(report).finally(() => { inventory = undefined; }); };
  const timer = setInterval(tick, 5000);
  const inventoryTimer = setInterval(scan, 120_000);
  timer.unref();
  inventoryTimer.unref();
  app.addHook('onReady', async () => { tick(); scan(); });
  app.addHook('preClose', async () => {
    clearInterval(timer);
    clearInterval(inventoryTimer);
    await Promise.all([lifecycle, inventory]);
  });
}
