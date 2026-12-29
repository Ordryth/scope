import { calculateCostMicros } from '@scope/core';
import { spotAttempts, type Database, type deployments } from '@scope/db';
import { sql } from 'drizzle-orm';
import { ApiError, type jobOptions } from '@scope/shared';
import type { z } from 'zod';
import { catalog, inventory, fresh, poolFor, type RegionalOffer } from './catalog.js';
import { registry, type Market } from './config.js';

type Deployment = typeof deployments.$inferSelect;
type Options = z.output<typeof jobOptions>;
const reference: Record<string, number> = {
  t4: 70,
  l4: 48,
  a10: 35,
  a10g: 35,
  'a100-40gb': 15,
  'a100-80gb': 13,
  h100: 8,
  h200: 7,
};
export type Recovery = { provider: string; region: string; forceDemand: boolean; exhausted?: Set<string> };
type History = {
  provider: string;
  region: string;
  gpu: string;
  samples: number;
  interruptions: number;
  hourSamples: number;
  hourInterruptions: number;
};
export function rank(
  rows: RegionalOffer[],
  market: Market,
  d: Deployment,
  input: Record<string, unknown>,
  o: Options,
  history: History[] = [],
  recovery?: Recovery,
) {
  const dim = (k: string, fallback: number) =>
    typeof input[k] === 'number' && input[k] > 0 ? Math.min(16384, input[k]) : fallback;
  const scale = (((dim('width', 1024) * dim('height', 1024)) / 1024 ** 2) * dim('steps', 30)) / 30;
  const candidates = rows.flatMap((r) => {
    if (!['auto', null, r.gpu].includes(d.gpuType) || r.vram < (d.minVramGb ?? 0) || r.cards < d.gpuCount)
      return [];
    const allowed =
      (!o.allowedProviders || o.allowedProviders.some((p) => p === r.provider)) &&
      (!o.allowedRegions || o.allowedRegions.includes(r.region));
    const estimatedSeconds = Math.max(1, reference[r.gpu] === undefined ? d.timeoutSeconds : Math.ceil(reference[r.gpu]! * scale));
    if (!Number.isFinite(estimatedSeconds) || estimatedSeconds > d.timeoutSeconds) return [];
    return [false, true].flatMap((isSpot) => {
      if (
        (isSpot && (!o.allowSpot || recovery?.forceDemand)) ||
        (!isSpot && (o.spotOnly || (o.allowSpot && !o.onDemandFallback && o.onDemandFallback !== undefined)))
      )
        return [];
      if (!o.allowSpot && o.mode === 'spot') return [];
      const h = history.find((v) => v.provider === r.provider && v.region === r.region && v.gpu === r.gpu);
      const rate = h?.samples
        ? h.hourSamples >= 10
          ? h.hourInterruptions / h.hourSamples
          : h.interruptions / h.samples
        : null;
      if (isSpot && recovery?.exhausted?.has([r.provider, r.region, r.instanceType].join('/'))) return [];
      const hourly = isSpot ? r.spotHourly : r.hourly;
      if (!hourly) return [];
      const hourlyMicros = Math.round(hourly / r.cards);
      const price = (hourlyMicros * d.gpuCount) / 1e6;

      const target = poolFor(market, r, isSpot, registry(d.containerImage));
      const cost = calculateCostMicros(BigInt(estimatedSeconds * d.gpuCount) * 1000n, hourlyMicros);
      const eligible =
        allowed &&
        fresh(r) &&
        inventory(r, isSpot) !== 'unavailable' &&
        !!target &&
        (r.provider === 'aws' || r.cards === d.gpuCount) &&
        (o.maxPricePerHour === undefined || price <= o.maxPricePerHour) &&
        (o.maxCostUsd === undefined || Number(cost.totalCostUsd) <= o.maxCostUsd) &&
        (o.maxWaitSeconds === undefined || target.coldStart <= o.maxWaitSeconds);
      return [
        {
          offer: r,
          target,
          allowed,
          eligible,
          hourlyMicros,
          estimate: {
            provider: r.provider,
            region: r.region,
            gpu: r.gpu,
            instanceType: r.instanceType,
            gpuType: r.gpu,
            isSpot,
            price,
            estimatedTime: estimatedSeconds,
            estimatedSeconds,
            estimatedCostUsd: Number(cost.totalCostUsd),
            estimatedCost: Number(cost.totalCostUsd),
            coldStartSeconds: target?.coldStart ?? null,
            interruptionRate: isSpot ? rate : null,
            availability: inventory(r, isSpot),
            eligible,
            cloudCostUsd: cost.cloudCostUsd,
            scopeFeeUsd: cost.scopeFeeUsd,
          },
        },
      ];
    });
  });
  const valid = candidates.filter((c) => c.eligible).sort((a, b) => a.offer.id.localeCompare(b.offer.id));
  const duration = (c: (typeof valid)[number]) => c.target!.coldStart + c.estimate.estimatedSeconds;
  const fastest = Math.min(...valid.map(duration)),
    cheapest = Math.min(...valid.map((c) => c.estimate.price));
  const score = (c: (typeof valid)[number]) => {
    if (o.mode === 'fastest') return duration(c);
    const risk = c.estimate.interruptionRate ?? 0;
    const adjusted = c.estimate.price * (1 + risk * Math.min(4, c.estimate.estimatedSeconds / 1800));
    if (o.mode === 'balanced') return duration(c) / fastest + adjusted / cheapest;
    return o.mode === 'cheapest' ? c.estimate.price : adjusted;
  };
  const tier = (c: (typeof valid)[number]) => {
    if (!c.estimate.isSpot) return recovery || o.mode === 'batch' || o.mode === 'spot' ? 3 : 0;
    if (!recovery) return 0;
    if (c.offer.provider === recovery.provider) return c.offer.region === recovery.region ? 2 : 0;
    return 1;
  };
  valid.sort(
    (a, b) =>
      tier(a) - tier(b) ||
      (o.mode === 'fastest'
        ? Number(b.estimate.availability === 'available') - Number(a.estimate.availability === 'available')
        : 0) ||
      score(a) - score(b) ||
      a.estimate.price - b.estimate.price,
  );
  const selected = valid[0];
  const reason = {
    balanced: 'Lowest equally weighted relative hourly price and time to result',
    fastest: 'Prefer confirmed capacity, then shortest projected time to result',
    cheapest: 'Lowest eligible hourly price',
    spot: 'Lowest eligible spot hourly price',
    batch: 'Lowest eligible hourly price',
  }[o.mode];
  const comparable = candidates.filter(
    (c) =>
      selected &&
      fresh(c.offer) &&
      c.estimate.availability !== 'unavailable' &&
      c.offer.gpu === selected.offer.gpu &&
      c.offer.vram === selected.offer.vram &&
      c.estimate.isSpot === selected.estimate.isSpot &&
      (c.offer.cards === d.gpuCount || c.target?.aws),
  );
  const saving = (peers: typeof comparable) => {
    const baseline = Math.min(...peers.map((c) => c.estimate.price));
    return selected && Number.isFinite(baseline)
      ? Number((100 * (1 - selected.estimate.price / baseline)).toFixed(2))
      : null;
  };
  return {
    selected,
    estimates: candidates.filter((c) => c.allowed).map((c) => c.estimate),
    recommendation: selected
      ? {
          provider: selected.offer.provider,
          region: selected.offer.region,
          instanceType: selected.offer.instanceType,
          reason,
        }
      : null,
    vsAws: saving(comparable.filter((c) => c.offer.provider === 'aws')),
    vsBestAlternative: saving(comparable.filter((c) => c.offer.provider !== selected?.offer.provider)),
  };
}
export async function quote(
  db: Pick<Database, 'select'>,
  market: Market,
  d: Deployment,
  input: Record<string, unknown>,
  options: Options,
  recovery?: Recovery,
) {
  if (options.mode === 'spot' && !options.allowSpot)
    throw new ApiError('BAD_REQUEST', 'Spot mode requires allowSpot');
  const history = await db
    .select({
      provider: spotAttempts.provider,
      region: spotAttempts.region,
      gpu: spotAttempts.gpu,
      samples: sql<number>`count(*)::int`,
      interruptions: sql<number>`count(*) filter(where outcome='interrupted')::int`,
      hourSamples: sql<number>`count(*) filter(where extract(hour from created_at at time zone 'UTC')=extract(hour from now() at time zone 'UTC'))::int`,
      hourInterruptions: sql<number>`count(*) filter(where outcome='interrupted' and extract(hour from created_at at time zone 'UTC')=extract(hour from now() at time zone 'UTC'))::int`,
    })
    .from(spotAttempts)
    .where(sql`spot and outcome in ('completed','interrupted') and ended_at > now()-interval '30 days'`)
    .groupBy(spotAttempts.provider, spotAttempts.region, spotAttempts.gpu);
  return rank(await catalog(db, market), market, d, input, options, history, recovery);
}
