import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import { UnrecoverableError, type Job } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { deployments, finishJob, jobs, type Database } from '@scope/db';
import { jobSchema, type JobPayload } from '@scope/shared';
import type { LocalStorage } from '@scope/storage';
import { executeDocker, removeExecution } from './executors/docker.js';

function objectKey(orgId: string, id: string, token: string) { return `${orgId}/${id}/${token}.tar`; }

async function claim(db: Database, message: Job<JobPayload>) {
  const { jobId } = jobSchema.parse(message.data);
  if (message.id !== 'job_' + jobId) throw new UnrecoverableError('Queue and payload IDs differ');
  return db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for('update');
    if (!job || job.status === 'completed' || job.status === 'cancelled') return;
    if (job.status === 'failed') throw new UnrecoverableError('Job already failed');
    if (job.status === 'pending') throw new Error('Queue publication pending');
    const [deployment] = await tx.select().from(deployments)
      .where(and(eq(deployments.id, job.deploymentId), eq(deployments.orgId, job.orgId)));
    if (!deployment) throw new Error('Deployment missing');
    const gpuCount = job.executionGpuCount ?? deployment.gpuCount;
    const token = randomUUID();
    const maxAttempts = Math.max(1, message.opts.attempts ?? job.maxAttempts);
    const attempt = Math.max(message.attemptsMade + 1, job.startedAt ? job.attempt + 1 : 1);
    const now = new Date();
    await tx.update(jobs).set({ status: 'running', attempt: Math.min(attempt, maxAttempts), maxAttempts,
      executionToken: token, executionRateCents: 0, executionGpuCount: gpuCount, attemptStartedAt: now, startedAt: job.startedAt ?? now,
      error: null, errorCode: null, providerUsed: 'local', regionUsed: 'local', gpuTypeUsed: 'CPU',
    }).where(eq(jobs.id, jobId));
    return { job, deployment, token, attempt, maxAttempts, gpuCount, now };
  });
}

type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;

function elapsed(work: Claim) {
  return (work.job.gpuMs ?? 0n) + BigInt(Math.max(0, Date.now() - work.now.getTime())) * BigInt(work.gpuCount);
}

/** Consume one durable job. A new token fences an attempt reclaimed after a lost BullMQ lock. */
export function dockerProcessor(db: Database, docker: Docker, storage: LocalStorage, apiBase: string) {
  return async (message: Job<JobPayload>) => {
    const work = await claim(db, message);
    if (!work) return;
    const { job, deployment, attempt, maxAttempts, token } = work;
    const key = objectKey(job.orgId, job.id, token);
    let archive: { size: number; checksum: string };
    try {
      if (job.executionToken) {
        await removeExecution(docker, job.executionToken);
        await storage.delete(objectKey(job.orgId, job.id, job.executionToken));
      }
      if (attempt > maxAttempts) throw new Error('Interrupted execution exhausted the retry limit');
      archive = await executeDocker(docker, { jobId: job.id, token, attempt, input: job.input,
        image: deployment.containerImage, env: deployment.envVars ?? {}, timeoutSeconds: deployment.timeoutSeconds }, stream => storage.putStream(key, stream));
    } catch (error) {
      const reason = (error instanceof Error ? error.message : 'Execution failed').replaceAll('\0', '').slice(-2400);
      const gpuMs = elapsed(work);
      if (attempt >= maxAttempts) {
        await finishJob(db, job.orgId, job.id, { status: 'failed', executionToken: token, gpuMs,
          error: reason, errorCode: 'EXECUTION_FAILED', notify: true });
        throw new UnrecoverableError('Execution failed permanently');
      }
      await db.update(jobs).set({ status: 'queued', queuedAt: new Date(), gpuMs, error: reason, errorCode: 'RETRY_PENDING' })
        .where(and(eq(jobs.id, job.id), eq(jobs.status, 'running'), eq(jobs.executionToken, token)));
      console.warn('Job scheduled for retry', job.id, attempt, maxAttempts);
      throw new Error('Container attempt failed');
    }
    const { size, checksum } = archive;
    const outputUrl = new URL('/v1/jobs/job_' + job.id + '/output', apiBase).href;
    const result = await finishJob(db, job.orgId, job.id, {
      status: 'completed', executionToken: token, gpuMs: elapsed(work),
      output: { format: 'tar', sizeBytes: size, sha256: checksum }, outputUrl,
      archive: { key, size, checksum }, notify: true,
    });
    console.info('Job completed', job.id, attempt, result.gpuMs?.toString(), result.costUsd);
  };
}

/** Settle jobs that BullMQ exhausted during a worker crash or database outage. */
export async function repairFailed(db: Database, docker: Docker, message: Job<JobPayload>) {
  const parsed = jobSchema.safeParse(message.data);
  if (!parsed.success || message.id !== 'job_' + parsed.data.jobId) return;
  await db.transaction(async tx => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, parsed.data.jobId)).for('update');
    if (!job || !['queued','running','pending'].includes(job.status)) return;
    if (job.executionToken) await removeExecution(docker, job.executionToken);
    if (job.status !== 'running') {
      await tx.update(jobs).set({ status: 'running', startedAt: job.startedAt ?? new Date(),
        providerUsed: 'local', regionUsed: 'local', gpuTypeUsed: 'CPU' }).where(eq(jobs.id, job.id));
    }
    await finishJob(tx, job.orgId, job.id, { status: 'failed', gpuMs: job.gpuMs ?? 0n,
      error: job.error ?? message.failedReason ?? 'Worker interrupted', errorCode: 'EXECUTION_FAILED', notify: true });
  });
}
