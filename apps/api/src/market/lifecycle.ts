import { and, asc, eq, isNotNull, lte } from 'drizzle-orm';
import { cloudRuns, finishJob, jobs, type Database } from '@scope/db';
import { z } from 'zod';
import { artifactSize, artifactUrl } from './artifacts.js';
import { type RemotePool } from './config.js';
import { launch, observe, release } from './executors.js';
import { HttpError } from './providers/contract.js';
import { kubectl } from './providers/coreweave.js';
import { objectKey, runSpec } from './launcher.js';
import { interrupted } from './scheduler.js';

export type SavedSpec = { pool: RemotePool; model: z.output<typeof runSpec> };
const receipt = z
  .object({
    success: z.boolean(),
    interrupted: z.boolean().optional(),
    start: z.number().int().positive(),
    end: z.number().int().positive(),
    logs: z.string().max(65536).optional(),
    size: z.number().int().nonnegative().optional(),
    error: z.string().max(1000).optional(),
  })
  .refine((r) => r.end >= r.start);
async function readReceipt(p: RemotePool, key: string) {
  const url = await artifactUrl(p, key);
  const res = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (res.status === 404) return;
  if (!res.ok) throw new Error('Cannot read worker receipt: HTTP ' + res.status);
  return receipt.parse(await res.json());
}
export async function advanceCloud(db: Database, id: string) {
  // Commit dispatch intent before any remote create. Lambda has no idempotency token.
  const claim = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(cloudRuns)
      .where(and(eq(cloudRuns.jobId, id), lte(cloudRuns.nextPollAt, new Date())))
      .for('update');
    if (!run) return;
    const now = new Date(),
      lease = new Date(Date.now() + 90000);
    await tx
      .update(cloudRuns)
      .set({ dispatchAt: run.dispatchAt ?? now, nextPollAt: lease })
      .where(eq(cloudRuns.jobId, id));
    return { first: !run.dispatchAt, lease };
  });
  if (!claim) return;
  await db.transaction(async (tx) => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
    const [run] = await tx.select().from(cloudRuns).where(eq(cloudRuns.jobId, id)).for('update');
    if (
      !job?.placement ||
      ['completed', 'failed', 'cancelled'].includes(job.status) ||
      !run?.nextPollAt ||
      run.nextPollAt.getTime() !== claim.lease.getTime()
    )
      return;
    const where = eq(cloudRuns.jobId, id);
    const saved = run.spec as SavedSpec,
      p = saved.pool,
      s = runSpec.parse(saved.model);
    const key = objectKey(s);
    const instanceJob = p.provider === 'lambda' || p.provider === 'runpod';
    const deadline =
      run.dispatchAt!.getTime() + (Math.max(900, p.coldStartSeconds * 3) + s.timeout + 300) * 1000;
    const expired = Date.now() >= deadline;
    const st = await observe(p, s, run.remoteId).catch((err) => {
      if (!expired && !run.cancelRequested) throw err;
      if (instanceJob && !run.remoteId) throw err;
      return {
        state: 'failed' as const,
        id: run.remoteId ?? undefined,
        start: undefined,
        end: undefined,
        interrupted: false,
        error: 'Provider status unavailable at shutdown',
      };
    });
    const remoteId = st.id ?? run.remoteId;
    await tx
      .update(cloudRuns)
      .set({ remoteId, nextPollAt: new Date(Date.now() + 10000) })
      .where(where);
    const orphanReceipt = p.provider === 'runpod' && !claim.first && !remoteId && st.state === 'missing' && !expired
      ? await readReceipt(p,key + '.json') : undefined;
    if (st.state === 'missing' && !run.remoteId && !expired && !run.cancelRequested && !orphanReceipt) {
      if (!claim.first && instanceJob) return;
      const [archive, receipt] = await Promise.all([
        artifactUrl(p, key, true),
        artifactUrl(p, key + '.json', true),
      ]);
      try {
        const remoteId = await launch(p, s, { archive, receipt, blob: p.provider === 'azure' });
        await tx.update(cloudRuns).set({ remoteId }).where(where);
        await tx
          .update(jobs)
          .set({ status: 'queued', queuedAt: job.queuedAt ?? new Date() })
          .where(eq(jobs.id, id));
        return;
      } catch (err) {
        if (!(err instanceof HttpError && [400, 401, 403, 404, 409, 422].includes(err.status))) throw err;
        st.state = 'failed';
        st.error = err.message;
      }
    }
    if (
      st.state === 'missing' &&
      run.remoteId &&
      !run.cancelRequested &&
      job.status === 'queued' &&
      Date.now() - run.dispatchAt!.getTime() < 120000
    )
      return;
    // An ambiguous Lambda launch must be rediscovered before acknowledging cancellation.
    if (run.cancelRequested && instanceJob && !claim.first && !remoteId && !expired) return;
    const terminal = st.state === 'completed' || st.state === 'failed';
    const result = orphanReceipt ?? (
      !run.cancelRequested &&
      !expired &&
      !!remoteId &&
      p.provider !== 'coreweave' &&
      (terminal || (p.spot && !!remoteId) || (instanceJob && (st.state === 'running' || st.state === 'missing')))
        ? await readReceipt(p, key + '.json')
        : undefined);
    const start =
      result?.start ??
      (st.start || job.startedAt?.getTime() || (st.state === 'running' ? Date.now() : undefined));
    if (
      !run.cancelRequested &&
      job.placement.spot &&
      st.state === 'queued' &&
      !job.startedAt &&
      Date.now() - run.dispatchAt!.getTime() >
        ((job.options as { maxWaitSeconds?: number })?.maxWaitSeconds ??
          Math.max(300, p.coldStartSeconds * 3)) *
          1000 &&
      (await interrupted(tx, job, 0n, job.placement.instanceType, new Date(), 'no-capacity'))
    ) {
      await tx.update(cloudRuns).set({ nextPollAt: null, remoteId }).where(where);
      return;
    }
    if (!run.cancelRequested && job.placement.spot && (st.interrupted || result?.interrupted)) {
      const end = result?.end ?? (st.end || Date.now());
      if (
        await interrupted(
          tx,
          job,
          BigInt(start ? Math.max(0, end - start) : 0) * BigInt(s.cards),
          st.error ?? 'Provider preemption',
          new Date(end),
        )
      ) {
        await tx.update(cloudRuns).set({ nextPollAt: null, remoteId }).where(where);
        return;
      }
    }
    if (
      !terminal &&
      !run.cancelRequested &&
      !expired &&
      !(instanceJob && result) &&
      st.state !== 'missing'
    ) {
      await tx
        .update(jobs)
        .set({
          status: st.state === 'running' || job.startedAt ? 'running' : 'queued',
          startedAt: start ? new Date(start) : null,
          queuedAt: job.queuedAt ?? new Date(),
        })
        .where(eq(jobs.id, id));
      return;
    }
    let success =
      !expired &&
      !run.cancelRequested &&
      (st.state === 'completed' || (instanceJob && result?.success)) &&
      (p.provider === 'coreweave' || !!result?.success);
    const size = success ? await artifactSize(p, key) : undefined;
    success = !!success && size !== undefined && (p.provider === 'coreweave' || size === result?.size);
    const end = result?.end ?? (st.end || Date.now());
    const gpuMs = BigInt(start ? Math.max(0, end - start) : 0) * BigInt(s.cards);
    const status = run.cancelRequested ? 'cancelled' : success ? 'completed' : 'failed';
    await tx
      .update(jobs)
      .set({ status: 'running', startedAt: start ? new Date(start) : null })
      .where(eq(jobs.id, id));
    await finishJob(tx, job.orgId, id, {
      status,
      gpuMs,
      completedAt: new Date(end),
      notify: true,
      hourlyMicros: Math.round((job.placement.pricePerHour * 1e6) / s.cards),
      ...(success
        ? {
            archive: {
              provider: p.provider === 'azure' ? 'blob' : p.provider === 'gcp' ? 'gcs' : 's3',
              key,
              size: size!,
            },
            output: { format: 'tar', sizeBytes: size },
            outputUrl: new URL(
              '/v1/jobs/job_' + id + '/output',
              process.env.SCOPE_API_BASE_URL ?? 'http://localhost:3000',
            ).href,
          }
        : {
            error: run.cancelRequested
              ? 'Cancelled by user'
              : (result?.error ??
                st.error ??
                (expired ? 'Cloud execution deadline exceeded' : 'Execution failed or output unavailable')),
            errorCode: run.cancelRequested ? 'CANCELLED' : expired ? 'TIMEOUT' : 'EXECUTION_FAILED',
          }),
    });
    let logs = result?.logs;
    if (p.provider === 'coreweave' && remoteId) {
      logs = await kubectl(p,['logs','job/'+remoteId,'-c','model','--tail=1000','--limit-bytes=65000']).catch(() => undefined);
    }
    if (logs) await tx.update(cloudRuns).set({logTail:logs.slice(-65536)}).where(where);
    // Commit settlement before deleting evidence. Cleanup has its own retry cursor.
    await tx.update(cloudRuns).set({ nextPollAt: new Date(), remoteId }).where(where);
  });
}
export async function pollCloud(db: Database, report: (e: unknown) => void, poolId?:string) {
  const due = await db
    .select({ id: cloudRuns.jobId, status: jobs.status, spec: cloudRuns.spec, remoteId: cloudRuns.remoteId })
    .from(cloudRuns)
    .innerJoin(jobs, eq(jobs.id, cloudRuns.jobId))
    .where(and(lte(cloudRuns.nextPollAt, new Date()),poolId ? eq(cloudRuns.poolId,poolId) : undefined))
    .orderBy(asc(cloudRuns.nextPollAt))
    .limit(32);
  for (const r of due) {
    try {
      if (['failed', 'cancelled', 'completed'].includes(r.status)) {
        const { pool, model } = r.spec as SavedSpec;
        await release(pool, model, r.remoteId);
        await db.update(cloudRuns).set({ nextPollAt: null }).where(eq(cloudRuns.jobId, r.id));
      } else await advanceCloud(db, r.id);
    } catch (error) {
      report(error);
      await db
        .update(cloudRuns)
        .set({ nextPollAt: new Date(Date.now() + 30000) })
        .where(and(eq(cloudRuns.jobId, r.id), isNotNull(cloudRuns.nextPollAt)));
    }
  }
}
