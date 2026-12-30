import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, isNull, lte, sql } from 'drizzle-orm';
import {
  batchRuns,
  cloudRuns,
  finishJob,
  jobPlans,
  jobs,
  spotAttempts,
  spotSamples,
  webhookOutbox,
  type CheckpointStore,
  type Database,
} from '@scope/db';
import { ApiError, jobOptions } from '@scope/shared';
import type { Market } from './config.js';
import { recoverConnected } from '../services/connected-submit.js';
import { quote } from './router.js';
import { release } from './executors.js';
import type { SavedSpec } from './lifecycle.js';
import { resumePoint, type WorkerCheckpoint } from './checkpoints.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Job = typeof jobs.$inferSelect;
type Plan = typeof jobPlans.$inferSelect;
export async function finishWaiting(tx: Tx, j: Job, status: 'failed' | 'cancelled', reason: string) {
  const [a] = await tx.select().from(spotAttempts).where(eq(spotAttempts.jobId, j.id)).limit(1);
  if (a) {
    await tx.update(jobs).set({ status: 'running' }).where(eq(jobs.id, j.id));
    await finishJob(tx, j.orgId, j.id, {
      status,
      gpuMs: 0n,
      hourlyMicros: 0,
      error: reason,
      errorCode: status === 'cancelled' ? 'CANCELLED' : 'SPOT_POLICY',
      notify: true,
    });
  } else {
    await tx.update(jobs).set({ status, error: reason, completedAt: new Date() }).where(eq(jobs.id, j.id));
    if (j.webhookUrl) await tx.insert(webhookOutbox).values({ jobId: j.id });
  }
  await tx.update(cloudRuns).set({ nextPollAt: new Date() }).where(eq(cloudRuns.jobId, j.id));
  await tx.update(jobPlans).set({ nextAt: null }).where(eq(jobPlans.jobId, j.id));
}
export async function interrupted(
  tx: Tx,
  j: Job,
  gpuMs: bigint,
  reason: string,
  end: Date,
  outcome: 'interrupted' | 'no-capacity' = 'interrupted',
) {
  if (!j.placement?.spot) return false;
  const [closed] = await tx
    .update(spotAttempts)
    .set({ outcome, endedAt: end, gpuMs, reason: reason.slice(0, 500) })
    .where(and(eq(spotAttempts.jobId, j.id), isNull(spotAttempts.endedAt)))
    .returning({ id: spotAttempts.id });
  if (!closed) return false;
  await tx.update(jobs).set({ status: 'interrupted' }).where(eq(jobs.id, j.id));
  await tx.update(jobPlans).set({ nextAt: new Date(), sweepAt: new Date() }).where(eq(jobPlans.jobId, j.id));
  return true;
}
export async function place(tx: Tx, j: Job, plan: Plan, market: Market, initial = false) {
  const o = jobOptions.parse(j.options),
    d = { ...plan.deployment },
    input = (j.input ?? {}) as Record<string, unknown>;
  const attempts = await tx
    .select()
    .from(spotAttempts)
    .where(eq(spotAttempts.jobId, j.id))
    .orderBy(desc(spotAttempts.ordinal));
  const previous = attempts[0];
  // Release the old execution using its immutable remote name, even after an API restart.
  if (previous) {
    const [old] = await tx.select().from(cloudRuns).where(eq(cloudRuns.jobId, j.id));
    if (old) {
      const { pool, model } = old.spec as SavedSpec;
      await release(pool, model, old.remoteId);
    }
    await tx.delete(cloudRuns).where(eq(cloudRuns.jobId, j.id));
    await tx.delete(batchRuns).where(eq(batchRuns.jobId, j.id));
    d.gpuType = previous.gpu as typeof d.gpuType;
  }
  const losses = attempts.filter((a) => a.outcome === 'interrupted').length;
  const forceDemand = losses >= o.maxInterruptions;
  if (forceDemand && (o.spotOnly || !o.onDemandFallback))
    return finishWaiting(tx, j, 'failed', 'Spot interruption limit reached');
  const remaining = plan.deadline ? Math.floor((plan.deadline.getTime() - Date.now()) / 1000) : Infinity;
  if (remaining <= 0) return finishWaiting(tx, j, 'failed', 'Batch scheduling deadline expired');
  const exhausted = new Set(
    attempts
      .filter((a) => a.outcome === 'no-capacity' && a.endedAt && Date.now() - a.endedAt.getTime() < 300000)
      .map((a) => [a.provider, a.region, a.reason].join('/')),
  );
  const q = await quote(
    tx,
    market,
    d,
    input,
    o,
    previous ? { provider: previous.provider, region: previous.region, forceDemand, exhausted } : undefined,
  );
  const c = q.selected;
  let wait = !c?.target;
  if (
    c &&
    o.mode === 'batch' &&
    remaining > Math.max(180, c.estimate.estimatedSeconds + c.target!.coldStart + 120)
  ) {
    const [history] = await tx
      .select({
        p25: sql<number | null>`percentile_cont(0.25) within group(order by hourly)`,
        n: sql<number>`count(*)::int`,
      })
      .from(spotSamples)
      .where(and(eq(spotSamples.offerId, c.offer.id), sql`sampled_at>now()-interval '7 days'`));
    const [safer] = await tx.execute(sql`
      with hours as (
        select extract(hour from created_at at time zone 'UTC')::int h,
          avg((outcome='interrupted')::int) risk from spot_attempts
        where provider=${c.offer.provider} and region=${c.offer.region} and gpu=${c.offer.gpu} and spot
          and outcome in ('completed','interrupted') and ended_at>now()-interval '30 days'
        group by 1 having count(*)>=10
      )
      select 1 from hours cur join hours future on future.risk<cur.risk-0.05
      where cur.h=extract(hour from now() at time zone 'UTC')
        and mod(future.h-cur.h+24,24)*3600<${remaining - c.estimate.estimatedSeconds - c.target!.coldStart} limit 1`);
    wait =
      !!safer ||
      !c.estimate.isSpot ||
      (history!.n < 2 && Date.now() - j.createdAt.getTime() < 120000) ||
      (history!.p25 !== null && c.offer.spotHourly! > history!.p25);
  }
  if (wait || !c?.target) {
    if (initial && !o.spotOnly && o.onDemandFallback && o.mode !== 'batch')
      throw new ApiError('CONFLICT', 'No fresh configured GPU offer matches the deployment and budget');
    await tx
      .update(jobPlans)
      .set({ nextAt: new Date(Date.now() + Math.min(30, remaining) * 1000) })
      .where(eq(jobPlans.jobId, j.id));
    return;
  }
  const r = c.offer,
    remote = c.target.remote,
    ordinal = attempts.length + 1,
    runId = randomUUID();
  const store: CheckpointStore =
    remote?.provider === 'gcp'
      ? { provider: 'gcs', bucket: remote.bucket }
      : remote?.provider === 'azure'
        ? { provider: 'blob', bucket: remote.bucket, account: remote.storageAccount }
        : {
            provider: 's3',
            bucket: remote?.bucket ?? c.target.executor!.config.bucket,
            region: remote?.s3Region ?? c.target.executor!.config.region,
          };
  const resume = previous ? await resumePoint(tx, j.orgId, j.id) : undefined;
  const checkpoint: WorkerCheckpoint | undefined =
    c.estimate.isSpot || resume
      ? {
          provider: r.provider,
          store,
          spot: c.estimate.isSpot,
          interval:
            c.estimate.estimatedSeconds > 1800 && (c.estimate.interruptionRate ?? 0) > 0.15
              ? Math.max(5, Math.floor(o.checkpointInterval / 2))
              : o.checkpointInterval,
          prefix: ['checkpoints', j.orgId, j.id, runId, ''].join('/'),
          resume: resume?.url,
        }
      : undefined;
  const [attempt] = await tx
    .insert(spotAttempts)
    .values({
      id: runId,
      jobId: j.id,
      ordinal,
      provider: r.provider,
      region: r.region,
      gpu: r.gpu,
      spot: c.estimate.isSpot,
      hourlyMicros: c.hourlyMicros,
      demandMicros: r.hourly === null ? null : Math.round(r.hourly / r.cards),
      store,
      resumedFrom: resume?.key,
    })
    .returning();
  const placement = {
    provider: r.provider,
    region: r.region,
    gpu: r.gpu,
    instanceType: r.instanceType,
    spot: c.estimate.isSpot,
    ...(c.target.aws && c.estimate.isSpot && { priceBasis: 'regional-spot-quote' as const, hostCards: r.cards }),
    pricePerHour: c.estimate.price,
    quotedAt: r.updatedAt.toISOString(),
    vsAws: q.vsAws,
    vsBestAlternative: q.vsBestAlternative,
  };
  d.timeoutSeconds = Math.min(d.timeoutSeconds, remaining);
  await tx
    .update(jobs)
    .set({
      status: previous ? 'queued' : 'pending',
      attempt: ordinal,
      startedAt: null,
      queuedAt: previous ? new Date() : j.queuedAt,
      placement,
      providerUsed: r.provider,
      regionUsed: r.region,
      gpuTypeUsed: r.gpu,
      executionGpuCount: d.gpuCount,
      maxAttempts: c.estimate.isSpot
        ? o.maxInterruptions + Number(!o.spotOnly && o.onDemandFallback)
        : Math.max(ordinal, c.target.aws ? 3 : 1),
    })
    .where(eq(jobs.id, j.id));
  if (c.target.aws && c.target.executor) {
    await tx
      .insert(batchRuns)
      .values({
        ...c.target.executor.prepare(j.id, d, input, j.priority, c.target.aws, checkpoint, ordinal),
        hourlyMicros: c.hourlyMicros,
      });
  } else if (remote) {
    const env: Record<string, string> = { ...d.envVars };
    for (const [k, v] of Object.entries(input))
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        env['SCOPE_INPUT_' + k] = typeof v === 'string' ? v : JSON.stringify(v);
    Object.assign(env, {
      SCOPE_JOB_INPUT: JSON.stringify(input),
      SCOPE_JOB_ID: 'job_' + j.id,
      SCOPE_JOB_ATTEMPT: String(ordinal),
    });
    if (Buffer.byteLength(JSON.stringify(env)) > 12000)
      throw new ApiError('BAD_REQUEST', 'Cloud execution environment exceeds 12 KiB');
    await tx
      .insert(cloudRuns)
      .values({
        jobId: j.id,
        poolId: remote.id,
        spec: {
          pool: remote,
          model: {
            id: j.id,
            executionId: attempt!.id,
            org: j.orgId,
            image: d.containerImage,
            env,
            timeout: d.timeoutSeconds,
            gpu: r.gpu,
            cards: d.gpuCount,
            checkpoint,
          },
        },
      });
  }
  await tx
    .update(jobPlans)
    .set({ nextAt: null, sweepAt: c.estimate.isSpot || previous ? new Date(Date.now() + 30000) : null })
    .where(eq(jobPlans.jobId, j.id));
}
export async function schedule(db: Database, market: Market | undefined, report: (e: unknown) => void) {
  const expired = await db
    .select({ id: jobs.id })
    .from(jobPlans)
    .innerJoin(jobs, eq(jobs.id, jobPlans.jobId))
    .where(
      sql`deadline<=now() and next_at is null and ${jobs.status} in ('pending','queued','running') and ${jobs.errorCode} is null`,
    )
    .limit(25);
  for (const { id } of expired)
    await db.transaction(async (tx) => {
      const [j] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update');
      if (!j || !['pending', 'queued', 'running'].includes(j.status)) return;
      await tx.update(jobs).set({ errorCode: 'DEADLINE_EXCEEDED' }).where(eq(jobs.id, id));
      if (j.providerUsed === 'aws')
        await tx
          .update(batchRuns)
          .set({ cancelRequested: true, nextPollAt: new Date() })
          .where(eq(batchRuns.jobId, id));
      else
        await tx
          .update(cloudRuns)
          .set({ cancelRequested: true, nextPollAt: new Date() })
          .where(eq(cloudRuns.jobId, id));
    });
  const due = await db
    .select({ id: jobPlans.jobId })
    .from(jobPlans)
    .innerJoin(jobs, eq(jobs.id, jobPlans.jobId))
    .where(and(lte(jobPlans.nextAt, new Date()), market ? undefined : sql`${jobs.connectionId} is not null`))
    .orderBy(asc(jobPlans.nextAt))
    .limit(25);
  for (const { id } of due) {
    try {
      await db.transaction(async (tx) => {
        const [j] = await tx.select().from(jobs).where(eq(jobs.id, id)).for('update', { skipLocked: true });
        if (!j || !['pending', 'interrupted'].includes(j.status)) return;
        const [p] = await tx.select().from(jobPlans).where(eq(jobPlans.jobId, id)).for('update');
        if (p?.nextAt && p.nextAt <= new Date()) {
          if (j.connectionId) await recoverConnected(tx, j, p.deployment);
          else if (market) await place(tx, j, p, market);
        }
      });
    } catch (e) {
      report(e);
      await db
        .update(jobPlans)
        .set({ nextAt: new Date(Date.now() + 15000) })
        .where(and(eq(jobPlans.jobId, id), lte(jobPlans.nextAt, new Date())));
    }
  }
}
