import { randomUUID } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { calculateCostMicros } from '@scope/core';
import { organizations, batchRuns, cloudConnections, deployments, jobPlans, jobs, spotAttempts, type Database } from '@scope/db';
import { ApiError, jobOptions, submitRequest } from '@scope/shared';
import { AwsProvider } from './aws-provider.js';
import { estimate } from './pricing.service.js';
import { recordedCloudCost } from './usage.service.js';
import { approvedImage, connection, awsCredentials, executorConfig, quotaCheck } from './connections.js';
import { runnerQuote, submitRunner } from './runner-jobs.js';
import { connectedSpotPrices } from './aws-spot.js';
import { resumePoint, type WorkerCheckpoint } from '../market/checkpoints.js';
import { finishWaiting } from '../market/scheduler.js';
import { awsInstance } from '../market/config.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
async function selectConnectedPool(
  config: Awaited<ReturnType<typeof executorConfig>>,
  c: Parameters<typeof awsCredentials>[0],
  d: typeof deployments.$inferSelect,
  o: z.output<typeof submitRequest>['options'],
) {
  if (!approvedImage(config.trustedImages, d.containerImage))
    throw new ApiError('FORBIDDEN', 'Use an immutable image approved in the AWS runner trustedImages list');
  if (
    o.mode === 'batch' ||
    (o.allowedProviders && !o.allowedProviders.includes('aws')) ||
    (o.allowedRegions && !o.allowedRegions.includes(c.region))
  )
    throw new ApiError('CONFLICT', 'The selected connection cannot satisfy the job placement options');
  const credentials = awsCredentials(c);
  const needsSpot = o.spotOnly || (o.allowSpot && !o.onDemandFallback);
  if (needsSpot && !config.spotCheckpointRecovery)
    throw new ApiError('CONFLICT', 'Update the AWS runner Terraform stack to enable Spot checkpoint recovery.');
  const candidates = config.pools
    .filter(
      (p) =>
        (!d.gpuType || d.gpuType === 'auto' || p.gpu === d.gpuType) &&
        p.cards >= d.gpuCount &&
        p.vram >= (d.minVramGb ?? 0) &&
        (!p.spot || (o.allowSpot && config.spotCheckpointRecovery)) &&
        (p.spot || !(o.spotOnly || (o.allowSpot && !o.onDemandFallback))),
    );
  const types = [...new Set(candidates.filter(p => p.spot).map(awsInstance).filter((t): t is string => !!t))];
  const rates = types.length ? await connectedSpotPrices(c.region, types).catch(() => new Map<string, number>()) : new Map<string, number>();
  let reason = 'No configured GPU pool satisfies the deployment requirements or price limit';
  const priced = candidates.flatMap(p => {
    if (!p.spot) return [{ ...p, demandMicros: p.hourlyMicros }];
    const usd = rates.get(awsInstance(p) ?? '');
    if (!usd) { reason = 'No current AWS Spot quote is available for the selected region and instance'; return []; }
    return [{ ...p, demandMicros: p.hourlyMicros, hourlyMicros: Math.max(1, Math.round(usd * 1e6 / p.cards)) }];
  }).filter(p => o.maxPricePerHour === undefined || p.hourlyMicros * d.gpuCount / 1e6 <= o.maxPricePerHour)
    .sort((a, b) => Number(!!b.spot) - Number(!!a.spot) || a.hourlyMicros - b.hourlyMicros);
  for (const p of priced) {
    const instance = awsInstance(p);
    if (!instance) continue;
    const quota = await quotaCheck(c.region, instance, !!p.spot, credentials).catch(() => {
      throw new ApiError('CONFLICT', 'Could not verify EC2 quotas. Check the runner role permissions.');
    });
    if (!quota.available) {
      reason =
        (p.spot ? 'Spot' : 'On-demand') +
        ' GPU quota in ' +
        c.region +
        ' is ' +
        quota.limit +
        ' vCPUs; ' +
        instance +
        ' requires ' +
        quota.required;
      continue;
    }
    return { p, instance };
  }
  throw new ApiError('CONFLICT', reason);
}
type Pool = Awaited<ReturnType<typeof selectConnectedPool>>;
type Deployment = typeof deployments.$inferSelect;
type Job = typeof jobs.$inferSelect;
type Options = z.output<typeof jobOptions>;

function attemptCost(d: Deployment, rate: number) {
  return Number(calculateCostMicros(BigInt(Math.max(60, d.timeoutSeconds) * d.gpuCount) * 1000n, rate).totalCostUsd);
}
function executionBudget(d: Deployment, { p }: Pool, o: Options) {
  const attempts = p.spot ? o.maxInterruptions : 3;
  const fallback = p.spot && !o.spotOnly && o.onDemandFallback &&
    (o.maxPricePerHour === undefined || p.demandMicros * d.gpuCount / 1e6 <= o.maxPricePerHour);
  return {
    attempts: attempts + Number(!!fallback),
    reserve: (attemptCost(d, p.hourlyMicros) * attempts + (fallback ? attemptCost(d, p.demandMicros) : 0)).toFixed(6),
  };
}
export async function reserveWorkspace(tx: Tx, orgId: string, reserve: string, maxCostUsd?: number, maxDailyCostUsd?: number) {
    const [org] = await tx.select({preferences:organizations.gpuPreferences}).from(organizations)
      .where(eq(organizations.id,orgId)).for('update');
    const limits = org?.preferences ?? {};
    // Desktops and jobs draw on the same workspace concurrency and spending limits.
    const desktopSpend = (period: 'day'|'month') => sql`(select coalesce(sum(hourly_usd *
      greatest(0,extract(epoch from (coalesce(stopped_at,greatest(expires_at,now())) -
        greatest(coalesce(started_at,case when stopped_at is null then created_at else stopped_at end),
          date_trunc(${period},now() at time zone 'UTC') at time zone 'UTC'))))/3600),0)
      from desktop_sessions where org_id=${orgId} and (stopped_at is null or stopped_at >=
        date_trunc(${period},now() at time zone 'UTC') at time zone 'UTC'))`;
    if (typeof limits.budget_limit_per_job === 'number' && Number(reserve) > limits.budget_limit_per_job)
      throw new ApiError('CONFLICT','Projected charge exceeds the workspace per-job GPU budget.');
    const daily = Math.min(maxDailyCostUsd ?? Infinity, Number(limits.budget_limit_daily ?? Infinity));
    if (Number.isFinite(daily)) {
      const [day] = await tx.execute(sql`select
        (select coalesce(sum(reserved_usd),0) from jobs where org_id=${orgId} and status in ('pending','queued','running','interrupted')) +
        (select coalesce(sum(${recordedCloudCost}),0) from usage_records where org_id=${orgId}
          and recorded_at >= date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') + ${desktopSpend('day')} as committed`);
      if (Number(day?.committed) + Number(reserve) > daily)
        throw new ApiError('CONFLICT','Daily GPU budget would be exceeded including active job reservations.');
    }
    const cap = z.coerce
      .number()
      .positive()
      .parse(process.env.SCOPE_WORKSPACE_MONTHLY_USD ?? 100);
    const maxJobs = z.coerce
      .number()
      .int()
      .positive()
      .parse(process.env.SCOPE_WORKSPACE_ACTIVE_JOBS ?? 2);
    const [totals] = await tx.execute(sql`select count(*)::int + (select count(*) from desktop_sessions where org_id=${orgId}
        and stopped_at is null) as active,coalesce(sum(reserved_usd),0) + ${desktopSpend('month')} +
        (select coalesce(sum(${recordedCloudCost}),0) from usage_records where org_id=${orgId}
        and recorded_at >= date_trunc('month',now() at time zone 'UTC') at time zone 'UTC') as spent
        from jobs where org_id=${orgId} and status in ('pending','queued','running','interrupted')`);
    if (Number(totals?.active) >= maxJobs)
      throw new ApiError('CONFLICT', 'Workspace active job limit reached');
    if (
      Number(reserve) + Number(totals?.spent) > cap ||
      (maxCostUsd !== undefined && Number(reserve) > maxCostUsd)
    )
      throw new ApiError(
        'CONFLICT',
        'Maximum projected execution charges exceed the workspace or job budget',
      );
}

export async function estimateConnected(
  db: Database,
  orgId: string,
  id: string,
  d: typeof deployments.$inferSelect,
  input: Record<string, unknown>,
  o: z.output<typeof submitRequest>['options'],
) {
  const c = await connection(db, orgId, id);
  if (c.provider !== 'aws') return runnerQuote(c, d, o).quote;
  if (c.status !== 'verified') throw new ApiError('CONFLICT', 'Select a verified AWS connection');
  const config = await executorConfig(c);
  const selected = await selectConnectedPool(config, c, d, o);
  const { p } = selected;
  const aws = new AwsProvider(
    { ...config, pools: [p] },
    process.env.SCOPE_PUBLIC_ORIGIN,
    awsCredentials(c),
  );
  try {
    const quote = estimate(d, input, aws, p);
    const { reserve, attempts } = executionBudget(d, selected, o);
    if (o.maxCostUsd !== undefined && Number(reserve) > o.maxCostUsd)
      throw new ApiError('CONFLICT', 'Maximum projected execution charges exceed the job budget');
    return { ...quote, reservedCostUsd: reserve, attempts };
  } finally {
    aws.close();
  }
}
export async function submitConnected(
  tx: Tx,
  orgId: string,
  d: typeof deployments.$inferSelect,
  body: z.output<typeof submitRequest>,
) {
  const [c] = await tx
    .select()
    .from(cloudConnections)
    .where(
      and(
        eq(cloudConnections.orgId, orgId),
        eq(cloudConnections.id, body.connectionId!),
        eq(cloudConnections.status, 'verified'),
        isNull(cloudConnections.removedAt),
      ),
    )
    .for('share');
  if (!c) throw new ApiError('CONFLICT', 'Select a verified provider connection owned by this workspace');
  if (c.provider !== 'aws') return submitRunner(tx, c, d, body);
  const config = await executorConfig(c);
  const o = body.options;
  const credentials = awsCredentials(c);
  const aws = new AwsProvider(config, process.env.SCOPE_PUBLIC_ORIGIN, credentials);
  try {
    const selected = await selectConnectedPool(config, c, d, o);
    const { attempts, reserve } = executionBudget(d, selected, o);
    await reserveWorkspace(tx, orgId, reserve, o.maxCostUsd, o.maxDailyCostUsd);
    const [j] = await tx.insert(jobs).values({
      orgId, deploymentId: d.id, connectionId: c.id, connectionConfig: config, reservedUsd: reserve,
      input: body.input, priority: body.priority, options: o, executionMode: o.mode,
      webhookUrl: body.webhookUrl, maxAttempts: attempts,
    }).returning();
    if (selected.p.spot)
      await tx.insert(jobPlans).values({jobId: j!.id, deployment: d, sweepAt: new Date(Date.now() + 30000)});
    await dispatchConnected(tx, aws, selected, j!, d, o, 1);
    return j!.id;
  } finally {
    aws.close();
  }
}

async function dispatchConnected(tx: Tx, aws: AwsProvider, { p, instance }: Pool, j: Job,
  d: Deployment, options: Options, ordinal: number, resume?: Awaited<ReturnType<typeof resumePoint>>) {
  let checkpoint: WorkerCheckpoint | undefined;
  if (p.spot || ordinal > 1) {
    const attemptId = randomUUID();
    const store = { provider: 's3' as const, bucket: aws.config.bucket, region: aws.config.region };
    checkpoint = { provider: 'aws', store, spot: !!p.spot, interval: options.checkpointInterval,
      prefix: ['checkpoints', j.orgId, j.id, attemptId, ''].join('/'), resume: resume?.url, resumeKey: resume?.key };
    await tx.insert(spotAttempts).values({ id: attemptId, jobId: j.id, ordinal, provider: 'aws',
      region: aws.config.region, gpu: p.gpu, spot: !!p.spot, store, hourlyMicros: p.hourlyMicros,
      demandMicros: p.demandMicros, resumedFrom: resume?.key });
  }
  const run = aws.prepare(j.id, d, j.input as Record<string, unknown>, j.priority, p, checkpoint, ordinal, options.command);
  // Each recovery dispatch has its own durable Step Functions execution and billing segment.
  run.request.RetryStrategy = { Attempts: checkpoint ? 1 : 3 };
  if (ordinal > 1) await tx.delete(batchRuns).where(eq(batchRuns.jobId, j.id));
  await tx.insert(batchRuns).values(run);
  await tx.update(jobs).set({
    status: ordinal > 1 ? 'queued' : 'pending', attempt: ordinal,
    providerUsed: 'aws', regionUsed: aws.config.region, gpuTypeUsed: p.gpu, executionGpuCount: d.gpuCount,
    ...(ordinal > 1 && { providerState: null, statusReason: null, queuedAt: new Date() }),
    placement: { provider: 'aws', region: aws.config.region, gpu: p.gpu, instanceType: instance, spot: !!p.spot,
      pricePerHour: p.hourlyMicros * d.gpuCount / 1e6,
      ...(p.spot && { priceBasis: 'regional-spot-quote' as const, hostCards: p.cards, demandMicros: p.demandMicros }),
      quotedAt: new Date().toISOString(), vsAws: null, vsBestAlternative: null },
  }).where(eq(jobs.id, j.id));
}

/** Called with the job and plan locked. A connected job always uses its selected billing account. */
export async function recoverConnected(tx: Tx, j: Job, d: Deployment) {
  // Serialize recovery admission with a concurrent disconnect or failed verification.
  const [c] = await tx.select().from(cloudConnections)
    .where(and(eq(cloudConnections.orgId, j.orgId), eq(cloudConnections.id, j.connectionId!)))
    .for('share');
  const fail = (reason: string) => finishWaiting(tx, j, 'failed', reason);
  if (!c || c.removedAt || c.status !== 'verified') return fail('AWS connection disconnected or unverified during recovery');
  const options = jobOptions.parse(j.options);
  const attempts = await tx.select().from(spotAttempts).where(eq(spotAttempts.jobId, j.id)).orderBy(desc(spotAttempts.ordinal));
  const previous = attempts[0];
  if (!previous || !previous.endedAt) throw Error('No closed Spot attempt to recover');
  const losses = attempts.filter(a => a.outcome === 'interrupted').length;
  const canFallback = !options.spotOnly && options.onDemandFallback;
  if (losses >= options.maxInterruptions && !canFallback) return fail('Spot interruption limit reached');
  const capacityRetryAt = previous.outcome === 'no-capacity' ? previous.endedAt.getTime() + 60000 : 0;
  const coolingDown = Date.now() < capacityRetryAt;
  const wait = async (reason: string, nextAt = new Date(Date.now() + 60000)) => {
    await tx.update(jobs).set({ statusReason: reason }).where(eq(jobs.id, j.id));
    await tx.update(jobPlans).set({ nextAt }).where(eq(jobPlans.jobId, j.id));
  };
  if (coolingDown && !canFallback)
    return wait('Waiting for Spot capacity in the connected region', new Date(capacityRetryAt));
  const forceDemand = losses >= options.maxInterruptions || coolingDown;
  let current: Awaited<ReturnType<typeof executorConfig>>;
  try { current = await executorConfig(c); }
  catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'CONFLICT') throw error;
    return wait(error.message);
  }
  if (current.bucket !== previous.store.bucket || !approvedImage(current.trustedImages, d.containerImage))
    return fail('The runner checkpoint bucket or approved image changed during recovery');
  const deployment = { ...d, gpuType: previous.gpu as Deployment['gpuType'] };
  const policy = forceDemand ? { ...options, allowSpot: false, spotOnly: false } : options;
  let selected: Pool;
  try { selected = await selectConnectedPool(current, c, deployment, policy); }
  catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'CONFLICT') throw error;
    // No eligible capacity or price right now. Keep the same cancellable job and reservation.
    if (losses >= options.maxInterruptions && options.maxPricePerHour !== undefined &&
        !current.pools.some(p => !p.spot && p.gpu === deployment.gpuType && p.cards >= d.gpuCount &&
          p.vram >= (d.minVramGb ?? 0) && p.hourlyMicros * d.gpuCount / 1e6 <= options.maxPricePerHour!))
      return fail('No on-demand fallback satisfies the GPU requirements and price limit');
    return wait(error.message);
  }
  const spent = attempts.reduce((n, a) => n + Number(calculateCostMicros(a.gpuMs ?? 0n, a.hourlyMicros).totalCostUsd), 0);
  if (Math.round((spent + attemptCost(d, selected.p.hourlyMicros)) * 1e6) > Math.round(Number(j.reservedUsd) * 1e6))
    return fail('Another attempt would exceed the reserved job budget');
  const aws = new AwsProvider(current, process.env.SCOPE_PUBLIC_ORIGIN, awsCredentials(c));
  try {
    const resume = await resumePoint(tx, j.orgId, j.id, aws.s3);
    await dispatchConnected(tx, aws, selected, j, deployment, options, previous.ordinal + 1, resume);
    await tx.update(jobs).set({ connectionConfig: current }).where(eq(jobs.id, j.id));
    await tx.update(jobPlans).set({ nextAt: null, sweepAt: new Date(Date.now() + 30000) }).where(eq(jobPlans.jobId, j.id));
  } finally { aws.close(); }
}
