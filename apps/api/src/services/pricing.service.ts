import { asc } from 'drizzle-orm';
import type { AwsProvider } from './aws-provider.js';
import { calculateCost, calculateCostMicros, marginPercent } from '@scope/core';
import { gpuPrices, type Database, type deployments } from '@scope/db';
import { ApiError } from '@scope/shared';

export async function pricing(db: Database, aws?: AwsProvider) {
  const rows = aws ? aws.config.pools.map(p => ({ gpuType: p.gpu, displayName: p.gpu.toUpperCase(), vramGb: p.vram, hourlyMicros: p.hourlyMicros })) :
    (await db.select().from(gpuPrices).orderBy(asc(gpuPrices.hourlyCents))).map(p => ({ ...p, hourlyMicros: p.hourlyCents * 10000 }));
  const rates = rows.map(price => {
    const second = calculateCostMicros(1000n, price.hourlyMicros);
    const minute = calculateCostMicros(60000n, price.hourlyMicros);
    return {
      gpuType: price.gpuType, displayName: price.displayName, vramGb: price.vramGb,
      cloudRatePerHour: (price.hourlyMicros / 1e6).toFixed(aws ? 6 : 2),
      cloudRatePerSecond: second.cloudCostUsd, scopeFeePerSecond: second.scopeFeeUsd,
      scopeRatePerSecond: second.ratePerSecond, scopeRatePerMinute: Number(minute.totalCostUsd).toFixed(4),
    };
  });
  return { pricing: rates, marginPercent, billingIncrement: 'second' };
}

// Reference runtimes for one 1024x1024, 30-step workload. These are planning assumptions.
const referenceSeconds: Record<string, number> = { l4: 48, a10g: 35, 'a100-40gb': 15, 'a100-80gb': 13, h100: 8 };
function dimension(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, 16384) : fallback;
}

/** Estimate compute time using the deployment constraints and workload dimensions. */
export async function estimate(db: Pick<Database, 'select'>, d: typeof deployments.$inferSelect, input: Record<string, unknown>, allowSpot = true, aws?: AwsProvider, selectedPool?: AwsProvider['config']['pools'][number]) {
  const scale = dimension(input.width, 1024) * dimension(input.height, 1024) / 1024 ** 2 * dimension(input.steps, 30) / 30;
  if (aws) {
    const p = selectedPool ?? aws.selectPool(d);
    const seconds = Math.max(1, referenceSeconds[p.gpu] === undefined ? d.timeoutSeconds : Math.ceil(referenceSeconds[p.gpu]! * scale));
    if (seconds > d.timeoutSeconds) throw new ApiError('CONFLICT', 'Estimated runtime exceeds deployment timeout');
    const cost = calculateCostMicros(BigInt(seconds * d.gpuCount) * 1000n, p.hourlyMicros);
    return { recommendation: 'balanced', estimates: ['fastest','balanced','cheapest'].map(option => ({
      option, provider: 'aws', region: aws.config.region, gpuType: p.gpu, isSpot: !!p.spot,
      estimatedSeconds: seconds, estimatedCostUsd: Number(cost.totalCostUsd), cloudCostUsd: cost.cloudCostUsd,
      scopeFeeUsd: cost.scopeFeeUsd, coldStartSeconds: 120, confidence: referenceSeconds[p.gpu] === undefined ? 0 : 0.7,
    })) };
  }
  const rows = await db.select().from(gpuPrices);
  const candidates = rows.filter(p => referenceSeconds[p.gpuType] && (!d.gpuType || d.gpuType === 'auto' || d.gpuType === p.gpuType)
    && p.vramGb >= (d.minVramGb ?? 0)).map(p => ({
      price: p, seconds: Math.max(1, Math.ceil(referenceSeconds[p.gpuType]! * scale)),
    })).filter(c => c.seconds <= d.timeoutSeconds);
  if (!candidates.length) throw new ApiError('CONFLICT', 'No priced GPU satisfies the deployment constraints');
  candidates.sort((a,b) => a.seconds - b.seconds);
  const fastest = candidates[0]!;
  const cheapest = [...candidates].sort((a,b) => a.price.hourlyCents * a.seconds - b.price.hourlyCents * b.seconds)[0]!;
  const balanced = candidates.find(c => c.price.gpuType === 'a100-40gb') ?? cheapest;
  const choice = (option: string, c: typeof fastest, spot = false) => {
    const cost = calculateCost(BigInt(c.seconds) * BigInt(d.gpuCount) * 1000n,
      spot ? Math.round(c.price.hourlyCents * 0.6) : c.price.hourlyCents);
    return { option, provider: 'aws', region: 'us-east-1', gpuType: c.price.gpuType, isSpot: spot,
      estimatedSeconds: c.seconds, estimatedCostUsd: Number(cost.totalCostUsd),
      cloudCostUsd: cost.cloudCostUsd, scopeFeeUsd: cost.scopeFeeUsd,
      coldStartSeconds: d.minWorkers > 0 ? 0 : spot ? 60 : 45, confidence: spot ? 0.6 : 0.7 };
  };
  return { estimates: [choice('fastest', fastest), choice('balanced', balanced), choice('cheapest', cheapest, allowSpot)], recommendation: 'balanced' };
}
