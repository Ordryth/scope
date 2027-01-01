import { organizations } from '@scope/db';
import { submitConnected } from './connected-submit.js';
import { and, asc, desc, eq, gt, lt, ne, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { checkMemberBudget } from './team-usage.js';
import type { AwsProvider } from './aws-provider.js';
import { cloudRuns,jobPlans,runnerTasks } from '@scope/db';
import type { Market } from '../market/config.js';
import { place, finishWaiting } from '../market/scheduler.js';
import { advanceBatchJob } from './batch-lifecycle.js';
import type { z } from 'zod';
import { getTransitionUpdates, type JobState } from '@scope/core';
import { batchRuns, deployments, jobs, queueOutbox, type Database } from '@scope/db';
import type { createJobQueue } from '@scope/queue';
import { ApiError, uuidPart, type submitRequest } from '@scope/shared';
import { pageResult, type Page } from './deployment.service.js';
import { estimate } from './pricing.service.js';

type Queue = ReturnType<typeof createJobQueue>;
type JobRow = typeof jobs.$inferSelect;

function present(j: JobRow) {
  return {
    ...j, id: 'job_' + j.id, orgId: 'org_' + j.orgId, deploymentId: 'dep_' + j.deploymentId,
    providerUpdatedAt:j.providerUpdatedAt?.toISOString() ?? null, execution: j.placement, cost: j.placement && j.costBreakdown ? { ...Object(j.costBreakdown), pricePerHour: j.placement.pricePerHour,
      savings: { vsAws: j.placement.vsAws, vsBestAlternative: j.placement.vsBestAlternative } } : j.costBreakdown,
    createdAt: j.createdAt.toISOString(), queuedAt: j.queuedAt?.toISOString() ?? null,
    startedAt: j.startedAt?.toISOString() ?? null, completedAt: j.completedAt?.toISOString() ?? null,
  };
}

async function get(db: Database, orgId: string, id: string, userId?: string) {
  const [row] = await db.select().from(jobs).where(and(eq(jobs.id, uuidPart(id)), eq(jobs.orgId, orgId),
    userId ? eq(jobs.userId, userId) : undefined));
  if (!row) throw new ApiError('NOT_FOUND', 'Job not found');
  return row;
}

/** Replay one durable queue change. Lock the job before its outbox row in every path. */
async function synchronize(db: Database, queue: Queue, id: string) {
  if (!queue.getBackend().redisVersion) throw new Error('Waiting for initial Redis connection');
  await db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
    const [entry] = await tx.select().from(queueOutbox).where(eq(queueOutbox.jobId, id));
    if (!job || !entry) return;
    const queueId = 'job_' + job.id;
    if (job.status === 'pending') {
      await queue.add('execute', { jobId: id }, { jobId: queueId, priority: job.priority });
      await tx.update(jobs).set(getTransitionUpdates('pending','queued')).where(eq(jobs.id, id));
    } else if (job.status === 'cancelled') {
      const removed = await queue.remove(queueId);
      if (!removed && await queue.getJob(queueId)) throw new Error('Queue job is locked');
    }
    await tx.delete(queueOutbox).where(eq(queueOutbox.jobId, id));
  });
}

/** Retry queue changes after Redis outages or interrupted API processes. */
export async function reconcileJobs(db: Database, queue: Queue, onFailure: (err: unknown) => void) {
  const entries = await db.select().from(queueOutbox).orderBy(asc(queueOutbox.createdAt)).limit(50);
  for (const entry of entries) {
    try { await synchronize(db, queue, entry.jobId); }
    catch (err) {
      onFailure(err);
      await db.update(queueOutbox).set({ createdAt: new Date() }).where(eq(queueOutbox.jobId, entry.jobId));
    }
  }
}

/** Submit, query and cancel jobs scoped to their owning organization. */
export function jobService(db: Database, queue: Queue, onFailure: (err: unknown) => void, aws?: AwsProvider, market?: Market) {
  type Body = z.output<typeof submitRequest>;
  type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
  async function create(tx: Tx, orgId: string, body: Body, requiresConnection: boolean, userId?: string | null) {
    const [d] = await tx.select().from(deployments).where(and(eq(deployments.id, uuidPart(body.deploymentId)),
      eq(deployments.orgId, orgId), ne(deployments.status, 'deleted'))).for('share');
    if (!d) throw new ApiError('NOT_FOUND', 'Deployment not found');
    if (d.status !== 'active') throw new ApiError('CONFLICT', 'Deployment is paused');
    if (body.options.mode === 'spot' && !body.options.allowSpot) throw new ApiError('BAD_REQUEST', 'Spot mode requires allowSpot');
    if(body.connectionId) return submitConnected(tx,orgId,{ ...d, gpuType: body.options.gpuType ?? d.gpuType },body,userId);
    if (await checkMemberBudget(tx, orgId, userId))
      throw new ApiError('CONFLICT', 'Select a connected provider for jobs with a member spending limit.');
    if (body.options.command || body.options.gpuType) throw new ApiError('BAD_REQUEST', 'Select a connection to override the GPU type');
    if(requiresConnection)throw new ApiError('CONFLICT','Connect and select a verified provider connection to run a job');
    if (market && (aws || market.pools.length)) {
      const id=randomUUID();
      const [j]=await tx.insert(jobs).values({id,orgId,userId,deploymentId:d.id,input:body.input,priority:body.priority,
        options:body.options,executionMode:body.options.mode,webhookUrl:body.webhookUrl}).returning();
      const [plan]=await tx.insert(jobPlans).values({jobId:id,deployment:d,
        deadline:body.options.mode==='batch'?new Date(Date.now()+(body.options.withinSeconds ?? 86400)*1000):null}).returning();
      await place(tx,j!,plan!,market,true);
      return id;
    }
    if (body.options.spotOnly || body.options.mode==='batch' || body.options.allowedProviders || body.options.allowedRegions || body.options.maxPricePerHour !== undefined)
      throw new ApiError('CONFLICT','Cloud marketplace execution is not configured');
    if (aws && body.options.maxCostUsd !== undefined) {
      const options = estimate(d, body.input, aws);
      const choice = body.options.mode === 'spot' ? 'cheapest' : body.options.mode;
      if (options.estimates.find(e => e.option === choice)!.estimatedCostUsd > body.options.maxCostUsd)
        throw new ApiError('CONFLICT', 'Estimated cost exceeds the job budget');
    }
    if (aws) {
      if (body.options.mode === 'spot') throw new ApiError('CONFLICT', 'No Spot queue is configured');
      const id = randomUUID();
      const run = aws.prepare(id, d, body.input, body.priority);
      const pool = aws.selectPool(d);
      await tx.insert(jobs).values({ id, orgId, userId, deploymentId: d.id, input: body.input, priority: body.priority,
        executionMode: body.options.mode, options: body.options, webhookUrl: body.webhookUrl,
        maxAttempts: 3, providerUsed: 'aws', regionUsed: aws.config.region, gpuTypeUsed: pool.gpu, executionGpuCount: d.gpuCount });
      await tx.insert(batchRuns).values(run);
      return id;
    }
    const [job] = await tx.insert(jobs).values({ orgId, userId, deploymentId: d.id, input: body.input, priority: body.priority,
      executionMode: body.options.mode, options: body.options, webhookUrl: body.webhookUrl }).returning({ id: jobs.id });
    await tx.insert(queueOutbox).values({ jobId: job!.id });
    return job!.id;
  }
  return {
    async submit(orgId: string, body: Body, submissionKey?: string, userId?: string | null) {
      const hash = submissionKey ? createHash('sha256').update(JSON.stringify(body, (_key, value: unknown) => {
        if (value && typeof value === 'object' && !Array.isArray(value))
          return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
        return value;
      })).digest('hex') : undefined;
      const id = await db.transaction(async tx => {
        const [org] = await tx.select({ required: organizations.requiresConnection, archivedAt: organizations.archivedAt })
          .from(organizations).where(eq(organizations.id, orgId)).for('update');
        if (!org || org.archivedAt) throw new ApiError('FORBIDDEN', 'Workspace is inactive.');
        if (submissionKey) {
          const [saved] = await tx.select({ id: jobs.id, hash: jobs.submissionHash, userId: jobs.userId }).from(jobs)
            .where(and(eq(jobs.orgId, orgId), eq(jobs.submissionKey, submissionKey)));
          if (saved) {
            if (saved.userId && saved.userId !== userId) throw new ApiError('CONFLICT', 'This Idempotency-Key is already in use.');
            if (saved.hash !== hash) throw new ApiError('CONFLICT', 'This Idempotency-Key was already used for different job parameters.');
            return saved.id;
          }
        }
        const created = await create(tx, orgId, body, org.required, userId);
        if (submissionKey) await tx.update(jobs).set({ submissionKey, submissionHash: hash }).where(eq(jobs.id, created));
        return created;
      });
      const job = await get(db,orgId,'job_' + id);
      if(job.connectionId) return present(job);
      if (market && (aws || market.pools.length) && job.providerUsed !== 'aws') return present(job);
      try { if (aws) await advanceBatchJob(db, aws, id); else await synchronize(db, queue, id); } catch (err) { onFailure(err); }
      return present(await get(db, orgId, 'job_' + id));
    },
    async get(orgId: string, id: string, userId?: string) { return present(await get(db, orgId, id, userId)); },
    async list(orgId: string, page: Page & { status?: JobState; order?: 'recent';deploymentId?:string;provider?:string;start?:string;end?:string;search?:string }, userId?: string) {
      const owner = userId ? eq(jobs.userId, userId) : undefined;
      const filters=and(eq(jobs.orgId,orgId),owner,page.status?eq(jobs.status,page.status):undefined,
        page.deploymentId?eq(jobs.deploymentId,uuidPart(page.deploymentId)):undefined,
        page.provider?eq(jobs.providerUsed,page.provider):undefined,
        page.start?sql`${jobs.createdAt} >= ${new Date(page.start).toISOString()}`:undefined,
        page.end?sql`${jobs.createdAt} < ${new Date(Date.parse(page.end)+86400000).toISOString()}`:undefined,
        page.search?sql`${jobs.id}::text like ${page.search.toLowerCase().replace(/^job_/,'')+'%'}`:undefined);
      if (page.order === 'recent') {
        const cursor = page.after ?? page.before;
        const direction = page.before ? asc : desc;
        const rows = await db.select().from(jobs).where(and(eq(jobs.orgId, orgId),
          filters,
          cursor ? sql`(${jobs.createdAt}, ${jobs.id}) ${page.before ? sql`>` : sql`<`}
            (select created_at, id from jobs where id = ${uuidPart(cursor)} and org_id = ${orgId}
            ${owner ? sql`and ${owner}` : sql``})` : undefined))
          .orderBy(direction(jobs.createdAt), direction(jobs.id)).limit(page.limit + 1);
        return pageResult(rows.map(present), page);
      }
      const rows = await db.select().from(jobs).where(and(eq(jobs.orgId, orgId),
        filters,
        page.after ? gt(jobs.id, uuidPart(page.after)) : undefined,
        page.before ? lt(jobs.id, uuidPart(page.before)) : undefined))
        .orderBy((page.before ? desc : asc)(jobs.id)).limit(page.limit + 1);
      return pageResult(rows.map(present), page);
    },
    async cancel(orgId: string, publicId: string, userId?: string) {
      const id = uuidPart(publicId);
      await db.transaction(async tx => {
        const where = and(eq(jobs.id, id), eq(jobs.orgId, orgId), userId ? eq(jobs.userId, userId) : undefined);
        const [job] = await tx.select().from(jobs).where(where).for('update');
        if (!job) throw new ApiError('NOT_FOUND', 'Job not found');
        const [plan]=await tx.select().from(jobPlans).where(eq(jobPlans.jobId,id)).for('update');
        if(plan?.nextAt){
          await finishWaiting(tx,job,'cancelled','Cancelled while awaiting capacity');
          return;
        }
        if (job.placement && job.providerUsed !== 'aws') {
          if (!['pending','queued','running'].includes(job.status)) throw new ApiError('CONFLICT','Job already finished');
          if(job.connectionId){
            if(job.providerState==='WAITING_FOR_RUNNER'){
              await tx.update(jobs).set({status:'cancelled',completedAt:new Date(),providerState:'CANCELLED'}).where(where);
              return;
            }
            await tx.update(runnerTasks).set({cancelRequested:true}).where(eq(runnerTasks.jobId,id));
            await tx.update(jobs).set({providerState:'CANCEL_REQUESTED'}).where(where);
            return;
          }
          await tx.update(cloudRuns).set({ cancelRequested:true,nextPollAt:new Date() }).where(eq(cloudRuns.jobId,id));
          return;
        }
        if (job.providerUsed === 'aws') {
          if (!aws && !job.connectionId) throw new ApiError('CONFLICT', 'AWS provider is offline');
          if (!['pending', 'queued', 'running'].includes(job.status)) throw new ApiError('CONFLICT', 'Job already finished');
          await tx.update(batchRuns).set({ cancelRequested: true, nextPollAt: new Date() }).where(eq(batchRuns.jobId, id));
          return;
        }
        if (job.status !== 'pending' && job.status !== 'queued') throw new ApiError('CONFLICT', 'Only pending and queued jobs can be cancelled');
        await tx.update(jobs).set(getTransitionUpdates(job.status, 'cancelled')).where(where);
        await tx.insert(queueOutbox).values({ jobId: id }).onConflictDoNothing();
      });
      try { await synchronize(db, queue, id); } catch (err) { onFailure(err); }
      return present(await get(db, orgId, publicId, userId));
    },
  };
}
