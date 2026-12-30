import { asc } from 'drizzle-orm';
import type { AwsProvider } from './aws-provider.js';
import { calculateCostMicros, marginPercent } from '@scope/core';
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
export function estimate(d: typeof deployments.$inferSelect, input: Record<string, unknown>, aws?: AwsProvider, selectedPool?: AwsProvider['config']['pools'][number]) {
  if (!aws) {
    return { recommendation: 'balanced', estimates: ['fastest','balanced','cheapest'].map(option => ({
      option, provider: 'local', region: 'local', gpuType: 'CPU', isSpot: false, estimatedSeconds: d.timeoutSeconds,
      basis: 'deployment timeout', estimatedCostUsd: 0, cloudCostUsd: '0.000000', scopeFeeUsd: '0.000000',
      coldStartSeconds: 0, confidence: 0,
    })) };
  }
  const scale = dimension(input.width, 1024) * dimension(input.height, 1024) / 1024 ** 2 * dimension(input.steps, 30) / 30;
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
