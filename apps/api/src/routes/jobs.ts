import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { AwsProvider } from '../services/aws-provider.js';
import { cloudRuns,runnerTasks,spotAttempts } from '@scope/db';
import { estimateConnected } from '../services/connected-submit.js';
import { jobProvider } from '../services/connections.js';
import { artifactUrl } from '../market/artifacts.js';
import { quote } from '../market/router.js';
import type { SavedSpec } from '../market/lifecycle.js';
import type { Market } from '../market/config.js';
import { batchRuns, jobs, organizations, outputs, type Database } from '@scope/db';
import { localJobStorage } from '@scope/storage';
import type { createJobQueue } from '@scope/queue';
import { ApiError, estimateRequest, httpUrl, jobResponse, money, pageFields, pageResponse, resourceId, singleCursor, status, submitRequest, uuidPart } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { findDeployment } from '../services/deployment.service.js';
import { jobService } from '../services/job.service.js';
import { estimate } from '../services/pricing.service.js';

const estimateResponse = z.object({
  recommendation: z.literal('balanced'), estimates: z.array(z.object({
    option: z.enum(['fastest','balanced','cheapest']), provider: z.string(), region: z.string(), gpuType: z.string(),
    isSpot: z.boolean(), estimatedSeconds: z.number(), estimatedCostUsd: z.number(), cloudCostUsd: money, scopeFeeUsd: money,
    coldStartSeconds: z.number(), confidence: z.number().min(0).max(1), basis: z.string().optional(),
  })),
});

export function registerJobs(app: FastifyInstance, db: Database, queue: ReturnType<typeof createJobQueue>, aws?: AwsProvider, market?: Market) {
  const service = jobService(db, queue, () => app.log.warn('Queue synchronization deferred'), aws, market);
  const read = { onRequest: authorize(db, 'jobs:read') };
  const write = { onRequest: authorize(db, 'jobs:write') };
  const params = z.object({ id: resourceId('job') });
  const query = z.object({ ...pageFields('job'), status: status.optional(), order: z.literal('recent').optional(),
    deploymentId:resourceId('dep').optional(),provider:z.string().max(50).optional(),start:z.string().date().optional(),
    end:z.string().date().optional(),search:z.string().regex(/^(job_)?[0-9a-f-]{1,36}$/i).optional()
  }).strict().refine(singleCursor, 'Choose one cursor');
  app.post('/jobs', write, async (r, reply) => {
    const key = validate(z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(), r.headers['idempotency-key']);
    const job = jobResponse.parse(await service.submit(r.orgId, validate(submitRequest, r.body), key, r.userId));
    return reply.code(202).header('Location', '/v1/jobs/' + job.id).send(job);
  });
  app.post('/jobs/estimate', read, async r => {
    const body = validate(estimateRequest, r.body);
    const d = await findDeployment(db,r.orgId,body.deploymentId);
    if (body.connectionId) return estimateConnected(db,r.orgId,body.connectionId,{ ...d, gpuType: body.options.gpuType ?? d.gpuType },body.input,body.options);
    if (body.options.command || body.options.gpuType) throw new ApiError('BAD_REQUEST', 'Select a connection to override the GPU type');
    const [org] = await db.select({ required: organizations.requiresConnection })
      .from(organizations).where(eq(organizations.id, r.orgId));
    if (org?.required) throw new ApiError('CONFLICT', 'Select a verified provider connection to estimate this job');
    if (market && (aws || market.pools.length)) {
      const { estimates, recommendation } = await quote(db,market,d,body.input,body.options);
      return { estimates, recommendation };
    }
    return estimateResponse.parse(estimate(d,body.input,aws));
  });
  app.get('/jobs', read, async r => pageResponse(jobResponse).parse(await service.list(r.orgId, validate(query, r.query), r.jobOwnerId)));
  async function history(id:string){
    return db.select({attempt:spotAttempts.ordinal,provider:spotAttempts.provider,region:spotAttempts.region,spot:spotAttempts.spot,
      started:spotAttempts.createdAt,ended:spotAttempts.endedAt,outcome:spotAttempts.outcome,reason:spotAttempts.reason,resumedFrom:spotAttempts.resumedFrom})
      .from(spotAttempts).where(eq(spotAttempts.jobId,uuidPart(id))).orderBy(spotAttempts.ordinal);
  }
  app.get('/jobs/:id',read,async r=>{
    const job=jobResponse.parse(await service.get(r.orgId,validate(params,r.params).id,r.jobOwnerId));
    return {...job,attempts:await history(job.id)};
  });
  app.get('/jobs/:id/output', read, async (r, reply) => {
    const {link}=validate(z.object({link:z.literal('1').optional()}),r.query);
    const download=(url:string)=>link ? reply.header('Cache-Control','private, no-store').send({url}) : reply.header('Cache-Control','private, no-store').redirect(url);
    const job = await service.get(r.orgId, validate(params, r.params).id, r.jobOwnerId);
    if (!job.outputUrl || job.status !== 'completed') throw new ApiError('NOT_FOUND', 'Job output is unavailable');
    if(job.connectionId && job.providerUsed !== 'aws') {
      const [task]=await db.select().from(runnerTasks).where(eq(runnerTasks.jobId,uuidPart(job.id)));
      if(task?.downloadUrl && task.downloadUpdatedAt && Date.now()-task.downloadUpdatedAt.getTime()<60000) return download(task.downloadUrl);
      await db.update(runnerTasks).set({downloadPending:true}).where(eq(runnerTasks.jobId,uuidPart(job.id)));
      return reply.header('Retry-After','5').code(503).send({error:{code:'RUNNER_OFFLINE',message:'Your runner is preparing a new download link. Retry in five seconds.',details:{}}});
    }
    const [archive] = await db.select({ key: outputs.storagePath, provider: outputs.storageProvider }).from(outputs).innerJoin(jobs, eq(jobs.id, outputs.jobId))
      .where(and(eq(jobs.orgId, r.orgId), eq(jobs.id, uuidPart(job.id)))).limit(1);
    if (archive && job.execution && job.providerUsed !== 'aws') {
      const [run] = await db.select({ spec:cloudRuns.spec }).from(cloudRuns).where(eq(cloudRuns.jobId,uuidPart(job.id)));
      if (!run) throw new ApiError('NOT_FOUND','Cloud output unavailable');
      return download(await artifactUrl((run.spec as SavedSpec).pool,archive.key));
    }
    if (archive?.provider === 's3') {

      const result = z.object({ bucket: z.string().optional() }).parse(job.output);
      const region=await jobProvider(db,job,aws);if(!region)throw new ApiError('CONFLICT','AWS execution region offline');
      try {return download(await region.download(archive.key, result.bucket));} finally {if(job.connectionId)region.close();}
    }
    if (archive?.provider === 'local') {
      if(link) return {local:true};
      const stream = await localJobStorage().openStream(archive.key);
      return reply.type('application/x-tar').header('Content-Disposition', `attachment; filename="${job.id}.tar"`)
        .header('Cache-Control', 'private, no-store').send(stream);
    }
    return download(httpUrl.parse(job.outputUrl));
  });
  app.get('/jobs/:id/logs', read, async r => {
    const job = await service.get(r.orgId, validate(params, r.params).id, r.jobOwnerId);
    if(job.providerUsed!=='aws' && job.placement){
      const [capture] = job.connectionId
        ? await db.select({logs:runnerTasks.logTail}).from(runnerTasks).where(eq(runnerTasks.jobId,uuidPart(job.id)))
        : await db.select({logs:cloudRuns.logTail}).from(cloudRuns).where(eq(cloudRuns.jobId,uuidPart(job.id)));
      const events=(await history(job.id)).flatMap(a=>[
        ...(a.resumedFrom?['Attempt '+a.attempt+' scheduled to resume from checkpoint '+a.resumedFrom]:[]),
        ...(a.outcome==='interrupted'?['Spot interrupted on '+a.provider+'/'+a.region+'. '+a.reason]:[])]);
      const q=validate(z.object({tail:z.coerce.number().int().min(1).max(1000).optional(),page:z.literal('1').optional(),attempt:z.coerce.number().optional(),token:z.coerce.number().int().nonnegative().default(0),until:z.coerce.number().optional()}).strict(),r.query);
      if (capture?.logs) events.push(...capture.logs.trimEnd().split(/\r?\n/));
      return q.page ? {messages:events.slice(q.token),token:String(events.length),attempt:0,caughtUp:true,terminal:['completed','failed','cancelled'].includes(job.status)} :
        {jobId:job.id,logs:(q.tail ? events.slice(-q.tail) : events).join('\n')};
    }
    if (job.providerUsed !== 'aws' || (!aws && !job.connectionId)) throw new ApiError('NOT_FOUND', 'AWS logs unavailable');
    const [run] = await db.select({ id: batchRuns.batchId }).from(batchRuns).where(eq(batchRuns.jobId, uuidPart(job.id)));
    const region=await jobProvider(db,job,aws);if(!region)throw new ApiError('CONFLICT','AWS execution region offline');
    try {
      const detail = run?.id ? await region.status(run.id) : undefined;
      const options = validate(z.object({ tail:z.coerce.number().int().min(1).max(1000).optional(), page: z.literal('1').optional(), attempt: z.coerce.number().int().nonnegative().default(0),
        token: z.string().max(8192).optional(), until: z.coerce.number().int().positive().optional() }).strict(), r.query);
      if (options.page) {
        const streams = [...new Set([...(detail?.attempts ?? []).map(a => a.container?.logStreamName),
          detail?.container?.logStreamName].filter((s): s is string => !!s))];
        const stream = streams[options.attempt];
        const page = stream ? await region.logPage(stream, options.token, options.until) : { messages: [], token: options.token };
        const drained = page.token === options.token;
        const advance = drained && options.attempt + 1 < streams.length;
        return { ...page, attempt: options.attempt + Number(advance), token: advance ? undefined : page.token,
          caughtUp: drained && !advance, terminal: ['completed','cancelled','failed'].includes(job.status) };
      }
      const stream = detail?.container?.logStreamName;
      return { jobId: job.id, logs: stream ? await region.logs(stream,options.tail) : '' };
    } finally {if(job.connectionId)region.close();}
  });
  if (aws || process.env.SCOPE_TRUSTED_PRINCIPAL) app.post('/jobs/:id/batch-completion', async (r, reply) => {
    const id = uuidPart(validate(params, r.params).id);
    const token = z.string().uuid().safeParse(r.headers.authorization?.replace(/^Bearer /, ''));
    if (!token.success || !r.headers.authorization?.startsWith('Bearer ')) throw new ApiError('UNAUTHORIZED', 'Invalid job token');
    const [run] = await db.select({ jobId: batchRuns.jobId }).from(batchRuns)
      .where(and(eq(batchRuns.jobId, id), eq(batchRuns.callbackToken, token.data)));
    if (!run) throw new ApiError('UNAUTHORIZED', 'Invalid job token');
    // The callback wakes the poller. Only Batch and the matching S3 object can settle billing.
    await db.update(batchRuns).set({ nextPollAt: new Date() })
      .where(and(eq(batchRuns.jobId, id), isNotNull(batchRuns.nextPollAt)));
    return reply.code(202).send();
  });
  app.post('/jobs/:id/cancel', write, async r => jobResponse.parse(await service.cancel(r.orgId, validate(params, r.params).id, r.jobOwnerId)));
}
