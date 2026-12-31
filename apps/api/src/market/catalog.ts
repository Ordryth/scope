import { and, eq, lt, sql } from 'drizzle-orm';
import { gpuOffers, poolInventory, spotSamples, type Database } from '@scope/db';
import { awsPrices, azurePrices, coreweavePrices, runpodPrices, gcpPrices, lambdaPrices, lambdaPublicPrices, type Offer } from './feeds.js';
import { awsInstance, type Market } from './config.js';
import { refreshInventory } from './inventory.js';

export const fresh = (r: Offer) => Date.now() - r.updatedAt.getTime() <= 15 * 60000;

export async function refreshCatalog(
  db: Database,
  market: Market,
  report: (feed: string, err: unknown) => void,
) {
  async function refresh(provider: string, read: () => Promise<Offer[]>, region?: string) {
    try {
      await db.transaction(async (tx) => {
        const lock = await tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtext(${'scope-prices/' + provider + '/' + (region ?? '*')})) as acquired`,
        );
        if (!lock[0]?.acquired) return;
        const rows = await read();
        const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
        await tx
          .delete(gpuOffers)
          .where(and(eq(gpuOffers.provider, provider), region ? eq(gpuOffers.region, region) : undefined));
        if (unique.length) await tx.insert(gpuOffers).values(unique);
        const samples = unique.flatMap((r) =>
          r.spotHourly ? [{ offerId: r.id, sampledAt: r.updatedAt, hourly: r.spotHourly }] : [],
        );
        if (samples.length) await tx.insert(spotSamples).values(samples).onConflictDoNothing();
      });
    } catch (e) {
      report(provider + (region ? '/' + region : ''), e);
    }
  }
  await db.delete(spotSamples).where(lt(spotSamples.sampledAt, new Date(Date.now() - 30 * 86400000)));
  const cw = new Map<string, string[]>();
  for (const p of market.pools.filter((p) => p.provider === 'coreweave'))
    cw.set(p.instanceType, [...(cw.get(p.instanceType) ?? []), p.region]);
  const gcp = market.pools.filter((p) => p.provider === 'gcp');
  await Promise.all([
    ...market.awsRegions.map((r) => refresh('aws', () => awsPrices(r), r)),
    ...[
      ...new Set([
        ...market.azureRegions,
        ...market.pools.filter((p) => p.provider === 'azure').map((p) => p.region),
      ]),
    ].map((region) => refresh('azure', () => azurePrices(region), region)),
    refreshInventory(db, market, report),
    refresh('coreweave', () => coreweavePrices(cw)),
    process.env.RUNPOD_API_KEY && refresh('runpod',runpodPrices),
    refresh('lambda', () => process.env.LAMBDA_API_KEY ? lambdaPrices(market.pools) : lambdaPublicPrices()),
    (gcp.length || process.env.SCOPE_GCP_BILLING_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS) &&
      refresh('gcp', () => gcpPrices(gcp, market.gcpRegions)),
  ]);
}
export function poolFor(market: Market, r: Offer, spot: boolean, image?: string) {
  const executor = market.aws?.config.region === r.region ? market.aws : market.aws?.region?.(r.region);
  if (r.provider === 'aws' && executor) {
    const aws = executor.config.pools.find(
      (p) => awsInstance(p) === r.instanceType && p.gpu === r.gpu && p.cards === r.cards && !!p.spot === spot,
    );
    if (aws && (!image || image === 'docker.io' || image === executor.config.registry))
      return { aws, executor, id: aws.queue, coldStart: aws.coldStartSeconds ?? 120 };
  }
  const remote = market.pools.find(
    (p) =>
      p.provider === r.provider &&
      p.region === r.region &&
      p.gpu === r.gpu &&
      p.cards === r.cards &&
      p.instanceType === r.instanceType &&
      p.spot === spot &&
      (!image || p.registries.includes(image)),
  );
  if (remote) return { remote, id: remote.id, coldStart: remote.coldStartSeconds };
}
type Capacity = { availability: string; observedAt: Date };
export type RegionalOffer = Offer & { demandInventory?: Capacity; spotInventory?: Capacity };
export async function catalog(db: Pick<Database, 'select'>, market: Market): Promise<RegionalOffer[]> {
  const [offers, observations] = await Promise.all([
    db.select().from(gpuOffers),
    db.select().from(poolInventory),
  ]);
  const byPool = new Map(observations.map((v) => [v.poolId, v]));
  return offers.map((r) => ({
    ...r,
    demandInventory: byPool.get(poolFor(market, r, false)?.id ?? ''),
    spotInventory: byPool.get(poolFor(market, r, true)?.id ?? ''),
  }));
}
export function inventory(r: RegionalOffer, spot: boolean) {
  const seen = spot ? r.spotInventory : r.demandInventory;
  return seen && Date.now() - seen.observedAt.getTime() < 15 * 60000
    ? seen.availability
    : fresh(r)
      ? r.availability
      : 'unknown';
}
export function describe(r: RegionalOffer, market: Market) {
  const availability = inventory(r, false);
  return {
    provider: r.provider,
    region: r.region,
    type: r.gpu,
    instanceType: r.instanceType,
    vram: r.vram,
    cards: r.cards,
    price: r.hourly === null ? null : r.hourly / r.cards / 1e6,
    spotPrice: r.spotHourly === null ? null : r.spotHourly / r.cards / 1e6,
    instancePrice: r.hourly === null ? null : r.hourly / 1e6,
    availability,
    spotAvailability: inventory(r, true),
    inventoryUpdatedAt: r.demandInventory?.observedAt ?? (r.availability !== 'unknown' ? r.updatedAt : null),
    available: availability === 'unknown' ? null : availability === 'available',
    stale: !fresh(r),
    updatedAt: r.updatedAt,
    configured: !!(poolFor(market, r, false) || poolFor(market, r, true)),
    source: r.source,
  };
}
