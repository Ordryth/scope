import { and, asc, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { batchRuns, finishJob, jobs, spotAttempts, type Database } from '@scope/db';
import { AwsProvider, meteredMs, scopeState } from './aws-provider.js';
import { jobProvider } from './connections.js';
import { interrupted } from '../market/scheduler.js';

export async function advanceBatchJob(db: Database, fallback: AwsProvider | undefined, id: string) {
  await db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
    const [run] = await tx.select().from(batchRuns).where(eq(batchRuns.jobId, id)).for('update');
    if (!job || !run?.nextPollAt || run.nextPollAt.getTime() > Date.now()) return;
    const aws=await jobProvider(tx,job,fallback);
    if(!aws)throw Error('AWS execution region offline');
    try {
      const cursor = eq(batchRuns.jobId, id);
      await tx.update(batchRuns).set({ nextPollAt: new Date(Date.now() + 5000) }).where(cursor);
      if (!run.batchId) {
        const submission = await aws.submit(run);
        if (!submission) return;
        if ('error' in submission) {
          await tx.update(jobs).set({ status: 'running' }).where(eq(jobs.id, id));
          await finishJob(tx, job.orgId, id, { status: run.cancelRequested ? 'cancelled' : 'failed', gpuMs: 0n,
            hourlyMicros: run.hourlyMicros, error: submission.error, errorCode: 'SUBMIT_FAILED', notify: true });
          await tx.update(batchRuns).set({ nextPollAt: null }).where(cursor);
          return;
        }
        await tx.update(batchRuns).set({ batchId: submission.id }).where(cursor);
        await tx.update(jobs).set({ status: 'queued', queuedAt: new Date() }).where(eq(jobs.id, id));
        return;
      }
      const detail = await aws.status(run.batchId);
      if (!detail.status) throw new Error('Missing Batch status');
      await tx.update(jobs).set({providerState:detail.status,statusReason:detail.statusReason?.slice(0,1000) ?? null,providerUpdatedAt:new Date()}).where(eq(jobs.id,id));
      const state = scopeState(detail.status);
      const attempt = Math.max(1, detail.attempts?.length ?? 0);
      const displayAttempt=Math.max(job.attempt,attempt);
      const firstStart = detail.attempts?.find(a => a.startedAt)?.startedAt ?? detail.startedAt;
      const startedAt = job.startedAt ?? (firstStart ? new Date(firstStart) : null);
      if (state === 'queued' || state === 'running') {
        if (run.cancelRequested) await aws.cancel(run.batchId);
        else if(job.placement?.spot && detail.status==='RUNNABLE' && !firstStart &&
          (/INSUFFICIENT_INSTANCE_CAPACITY|VCPU_LIMIT_EXCEEDED/i.test(detail.statusReason ?? '') ||
           Date.now()-(detail.createdAt ?? job.queuedAt?.getTime() ?? Date.now()) > ((job.options as {maxWaitSeconds?:number})?.maxWaitSeconds ?? 300)*1000)){
          await aws.cancel(run.batchId,'SCOPE spot capacity timeout');
        }
        await tx.update(jobs).set({ status: state, startedAt, attempt:displayAttempt }).where(eq(jobs.id, id));
        return;
      }
      const cards = job.executionGpuCount!;
      const gpuMs = meteredMs(detail, cards);
      const completedAt = detail.stoppedAt ? new Date(detail.stoppedAt) : new Date();
      let hourlyMicros = run.hourlyMicros;
      if (gpuMs > 0n && job.placement?.priceBasis === 'regional-spot-quote' && job.placement.hostCards) {
        const rate = await aws.spotRate(detail, job.placement.instanceType, job.placement.hostCards).catch(() => undefined);
        if (rate !== undefined && rate > 0) {
          hourlyMicros = rate;
          if (!job.connectionId) {
            await tx.update(spotAttempts).set({ hourlyMicros: rate })
              .where(and(eq(spotAttempts.jobId, id), isNull(spotAttempts.endedAt)));
          }
          await tx.update(jobs).set({ placement: { ...job.placement, priceBasis: 'zonal-spot-history',
            pricePerHour: rate * cards / 1e6 } }).where(eq(jobs.id, id));
        }
      }
      const common = { gpuMs, completedAt, hourlyMicros, notify: true };
      if(state==='failed' && !run.cancelRequested && detail.statusReason==='SCOPE spot capacity timeout' &&
        await interrupted(tx,job,gpuMs,job.placement!.instanceType,completedAt,'no-capacity')){
        await tx.update(batchRuns).set({nextPollAt:null}).where(cursor);return;
      }
      const reclaimed=detail.container?.exitCode===75 || /spot.*(interrupt|terminat)|host ec2.*terminated|instance.*preempt/i.test(detail.statusReason ?? '');
      if(state==='failed' && !run.cancelRequested && reclaimed && await interrupted(tx,job,gpuMs,detail.statusReason ?? 'AWS Spot notice',completedAt)){
        await tx.update(batchRuns).set({nextPollAt:null}).where(cursor);return;
      }
      await tx.update(jobs).set({ status: 'running', startedAt, attempt:displayAttempt }).where(eq(jobs.id, id));
      if (state === 'completed') {
        const key = [job.orgId, id, run.batchId, attempt + '.tar'].join('/');
        const artifact = await aws.artifact(key).catch(error => {
          if (error?.$metadata?.httpStatusCode === 404) return undefined;
          throw error;
        });
        if (!artifact || artifact.count !== cards || artifact.gpu !== job.gpuTypeUsed || !/^[a-f0-9]{64}$/.test(artifact.checksum)) {
          await finishJob(tx, job.orgId, id, { ...common, status: 'failed', error: 'Batch succeeded but the S3 result is missing or invalid', errorCode: 'INVALID_OUTPUT' });
          await tx.update(batchRuns).set({ nextPollAt: null }).where(cursor);
          return;
        }
        const outputUrl = new URL('/v1/jobs/job_' + id + '/output', process.env.SCOPE_API_BASE_URL ?? 'http://localhost:3000').href;
        await finishJob(tx, job.orgId, id, { ...common, status: 'completed', outputUrl,
          archive: { provider: 's3', key, size: artifact.size, checksum: artifact.checksum },
          output: { format: 'tar', bucket: aws.config.bucket, s3Key: key, sizeBytes: artifact.size, sha256: artifact.checksum } });
      } else {
        const stream = detail.container?.logStreamName;
        const log = stream ? await aws.logs(stream).catch(() => '') : '';
        const reason = [detail.statusReason, detail.container?.reason, log].filter(Boolean).join('\n').slice(-2400);
        const cancelled = run.cancelRequested && detail.statusReason === 'Cancelled by SCOPE user';
        await finishJob(tx, job.orgId, id, { ...common, status: cancelled ? 'cancelled' : 'failed',
          error: reason || 'Batch execution failed', errorCode: cancelled ? 'CANCELLED' : 'EXECUTION_FAILED' });
      }
      await tx.update(batchRuns).set({ nextPollAt: null }).where(cursor);
    } finally {
      if (job.connectionId) aws.close();
    }
  });
}

/** Retry the oldest due rows first. A transient AWS failure must not starve newer jobs. */
export async function pollBatch(db: Database, aws: AwsProvider | undefined, report: (error: unknown) => void) {
  try {
    for(const region of aws?[aws,...(aws.additionalRegions ?? [])]:[]) await region.callbacks(async (id, token) => {
      await db.update(batchRuns).set({ nextPollAt: new Date() }).where(and(eq(batchRuns.jobId, id),
        eq(batchRuns.callbackToken, token), isNotNull(batchRuns.nextPollAt)));
    });
  } catch (error) { report(error); }
  const due = await db.select({ id: batchRuns.jobId }).from(batchRuns)
    .where(lte(batchRuns.nextPollAt, new Date())).orderBy(asc(batchRuns.nextPollAt)).limit(32);
  for (const { id } of due) {
    try { await advanceBatchJob(db, aws, id); }
    catch (error) {
      report(error);
      await db.update(batchRuns).set({ nextPollAt: new Date(Date.now() + 15000) })
        .where(and(eq(batchRuns.jobId, id), sql`${batchRuns.nextPollAt} <= now()`));
    }
  }
}
