import Fastify from 'fastify';
import { registerMcp } from './routes/mcp.js';
import cors from '@fastify/cors';
import { registerErrors } from './middleware/error-handler.js';
import { registerHealth } from './routes/health.js';
import { registerRoutes, type Services } from './routes/index.js';
import { pollDesktops } from './services/desktop-lifecycle.js';
import { pollBatch } from './services/batch-lifecycle.js';
import { refreshCatalog } from './market/catalog.js';
import { pollCloud } from './market/lifecycle.js';
import { schedule } from './market/scheduler.js';
import { pruneCheckpoints } from './market/checkpoints.js';
import { reconcileJobs } from './services/job.service.js';

/** Build the HTTP server and retry committed queue changes during its lifetime. */
export function buildServer(ready: () => Promise<void>, services?: Services) {
  const app = Fastify({ logger: { redact: ['req.headers.authorization','req.headers.cookie','res.headers.set-cookie'], serializers: { req: req => ({method:req.method,url:req.url?.split('?')[0]}) } } });
  const origins = process.env.SCOPE_DASHBOARD_ORIGINS?.split(',').map(s=>s.trim()).filter(Boolean);
  if (origins?.length) app.register(cors,{origin:origins,methods:['GET','POST','PATCH','DELETE'],allowedHeaders:['Authorization','Content-Type','Idempotency-Key','X-Scope-Workspace']});
  app.addHook('onSend',async(req,reply)=>{if(req.url.startsWith('/v1/'))reply.header('Cache-Control','private, no-store');});
  registerErrors(app);
  registerHealth(app, ready);
  if (services) {
    app.register(async mcp => registerMcp(mcp, services.db, services.rateLimitRedis));
    app.register(async api => registerRoutes(api, services), { prefix: '/v1' });
    // HTTP-only replicas share the primary API's database and queue.
    if (process.env.SCOPE_API_BACKGROUND_TASKS === 'false') return app;
    const market = services.market;
    if (market) {
      let refresh: Promise<void> | undefined;
      const reportRefreshError = (feed: string, error: unknown) =>
        app.log.warn({ feed, error: error instanceof Error ? error.name : 'unknown' }, 'GPU price refresh failed');
      const tick = () => {
        refresh ??= refreshCatalog(services.db, market, reportRefreshError)
          .catch(error => reportRefreshError('catalog', error))
          .finally(() => { refresh = undefined; });
      };
      const clock = setInterval(tick,120000);
      clock.unref();
      app.addHook('onReady',async () => { tick(); });
      app.addHook('preClose',async () => { clearInterval(clock); await refresh; });
    }
    let active: Promise<void> | undefined;
    const report = () => app.log.warn('Queue synchronization deferred');
    const timer = setInterval(() => {
      active ??= Promise.all([pollDesktops(services.db,report), reconcileJobs(services.db, services.queue, report), (market || process.env.SCOPE_TRUSTED_PRINCIPAL) && schedule(services.db,market,report), (market || process.env.SCOPE_TRUSTED_PRINCIPAL) && pruneCheckpoints(services.db), services.market && pollCloud(services.db, e => app.log.warn({error:e instanceof Error ? e.name : 'unknown'},'Cloud reconciliation deferred')), (services.aws || process.env.SCOPE_TRUSTED_PRINCIPAL) && pollBatch(services.db, services.aws,
        err => app.log.warn({ message: err instanceof Error ? err.message : 'unknown' }, 'Batch reconciliation deferred'))]).then(() => {}).catch(report).finally(() => { active = undefined; });
    }, 5000);
    timer.unref();
    app.addHook('preClose', async () => { clearInterval(timer); await active; });
  }
  return app;
}
