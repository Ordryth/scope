import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { calculateCostMicros } from '@scope/core';
import { batchRuns, cloudConnections, deployments, jobs, type Database } from '@scope/db';
import { ApiError, submitRequest } from '@scope/shared';
import { AwsProvider } from './aws-provider.js';
import { estimate } from './pricing.service.js';
import { approvedImage, connection, awsCredentials, executorConfig, quotaCheck } from './connections.js';
import { runnerQuote, submitRunner } from './runner-jobs.js';
import { connectedSpotPrices } from './aws-spot.js';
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
  const candidates = config.pools
    .filter(
      (p) =>
        (!d.gpuType || d.gpuType === 'auto' || p.gpu === d.gpuType) &&
        p.cards >= d.gpuCount &&
        p.vram >= (d.minVramGb ?? 0) &&
        (!p.spot || o.allowSpot) &&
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
function executionBudget(d: typeof deployments.$inferSelect, p: { spot?: boolean; hourlyMicros: number }) {
  const attempts = p.spot ? 1 : 3;
  const reserve = calculateCostMicros(
    BigInt(Math.max(60, d.timeoutSeconds) * d.gpuCount * attempts) * 1000n,
    p.hourlyMicros,
  ).totalCostUsd;
  return { attempts, reserve };
}
export async function reserveWorkspace(tx: Tx, orgId: string, reserve: string, maxCostUsd?: number) {
    const cap = z.coerce
      .number()
      .positive()
      .parse(process.env.SCOPE_WORKSPACE_MONTHLY_USD ?? 100);
    const maxJobs = z.coerce
      .number()
      .int()
      .positive()
      .parse(process.env.SCOPE_WORKSPACE_ACTIVE_JOBS ?? 2);
    const [totals] = await tx.execute(sql`select count(*)::int as active,coalesce(sum(reserved_usd),0) +
        (select coalesce(sum(cost_usd),0) from usage_records where org_id=${orgId}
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
  const { p } = await selectConnectedPool(config, c, d, o);
  const aws = new AwsProvider(
    { ...config, pools: [p] },
    process.env.SCOPE_PUBLIC_ORIGIN,
    awsCredentials(c),
  );
  try {
    const quote = await estimate(db, d, input, !!p.spot, aws, p);
    const { reserve, attempts } = executionBudget(d, p);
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
    const { p, instance } = await selectConnectedPool(config, c, d, o);
    const { attempts, reserve } = executionBudget(d, p);
    await reserveWorkspace(tx, orgId, reserve, o.maxCostUsd);
    const id = randomUUID();
    const run = aws.prepare(id, d, body.input, body.priority, p);
    run.request.RetryStrategy = { Attempts: attempts };
    await tx
      .insert(jobs)
      .values({
        id,
        orgId,
        deploymentId: d.id,
        connectionId: c.id,
        connectionConfig: config,
        reservedUsd: reserve,
        input: body.input,
        priority: body.priority,
        options: o,
        executionMode: o.mode,
        webhookUrl: body.webhookUrl,
        maxAttempts: attempts,
        providerUsed: 'aws',
        regionUsed: c.region,
        gpuTypeUsed: p.gpu,
        executionGpuCount: d.gpuCount,
        placement: {
          provider: 'aws',
          region: c.region,
          gpu: p.gpu,
          instanceType: instance,
          spot: !!p.spot,
          pricePerHour: p.hourlyMicros * d.gpuCount / 1e6,
          ...(p.spot && { priceBasis: 'regional-spot-quote' as const, hostCards: p.cards,
            demandMicros: p.demandMicros }),
          quotedAt: new Date().toISOString(),
          vsAws: null,
          vsBestAlternative: null,
        },
      });
    await tx.insert(batchRuns).values(run);
    return id;
  } finally {
    aws.close();
  }
}
