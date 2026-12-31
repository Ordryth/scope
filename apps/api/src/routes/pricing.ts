import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '@scope/db';
import { ApiError, cloudProvider, gpuType } from '@scope/shared';
import { publishedHardware } from '../market/hardware-data.js';
import { gcpPurchaseOptionsUrl, gcpReservationModels } from '../market/gcp-machines.js';
import { catalog, describe } from '../market/catalog.js';
import { gpuMemory, type Market } from '../market/config.js';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import type { AwsProvider } from '../services/aws-provider.js';
import { pricing } from '../services/pricing.service.js';

const response = z.object({ pricing: z.array(z.object({
  gpuType: z.string(), displayName: z.string(), vramGb: z.number(), cloudRatePerHour: z.string(),
  cloudRatePerSecond: z.string(), scopeFeePerSecond: z.string(),
  scopeRatePerSecond: z.string(), scopeRatePerMinute: z.string(),
})), marginPercent: z.number(), billingIncrement: z.literal('second') });

export function registerPricing(app: FastifyInstance, db: Database, aws?: AwsProvider, market: Market = { aws, pools:[], awsRegions:[], azureRegions:[], gcpRegions:[] }) {
  const read = { onRequest: authorize(db,'pricing:read',true) };
  const filters = z.object({ provider:cloudProvider.optional(), maxPrice:z.coerce.number().finite().nonnegative().optional(),
    vram:z.coerce.number().int().nonnegative().optional() }).strict();
  const google = publishedHardware.find(group => group.provider === 'gcp')!;
  app.get('/hardware', read, async () => ({
    deploymentTypes: gpuType.options,
    providers: publishedHardware,
    googleCloud: google.models,
    googleCloudSource: google.source,
  }));
  async function options(query: unknown) {
    const f = validate(filters,query);
    return (await catalog(db,market)).map(r => describe(r,market)).filter(r =>
      (!f.provider || r.provider === f.provider) && r.vram >= (f.vram ?? 0) &&
      (f.maxPrice === undefined || Math.min(r.price ?? Infinity,r.spotPrice ?? Infinity) <= f.maxPrice))
      .sort((a,b) => a.provider.localeCompare(b.provider) || a.region.localeCompare(b.region) || a.instanceType.localeCompare(b.instanceType));
  }
  const models = new Map<string, { name: string; vram: number | null }>();
  for (const [type, vram] of Object.entries(gpuMemory))
    models.set(type, { name: 'NVIDIA ' + type.toUpperCase(), vram });
  for (const group of publishedHardware) for (const m of group.models)
    if (!models.has(m.type)) models.set(m.type, { name: m.model, vram: m.vram });
  app.get('/gpus',read,async r => {
    const offers = await options(r.query);
    const { maxPrice, provider, vram: minimum } = validate(filters,r.query);
    const index = new Map(models);
    for (const offer of offers) if (!index.has(offer.type))
      index.set(offer.type, {name:offer.type.toUpperCase(),vram:offer.vram});
    return { gpus:[...index].flatMap(([type,{name,vram}]) => {
      const rows = offers.filter(o => o.type === type);
      const listed = publishedHardware.filter(g => (!provider || g.provider === provider) &&
        g.models.some(m => m.type === type && (minimum === undefined || (m.vram ?? 0) >= minimum)));
      if (!rows.length && (maxPrice !== undefined || (!listed.length && Object.keys(r.query as object).length))) return [];
      const best = rows.filter(o => !o.stale && o.availability !== 'unavailable' && o.price !== null &&
        (maxPrice ?? Infinity) >= o.price).sort((a,b) => a.price! - b.price!)[0];
      const spot = rows.filter(o => !o.stale && o.spotAvailability !== 'unavailable' && o.spotPrice !== null && o.spotPrice <= (maxPrice ?? Infinity)).sort((a,b) => a.spotPrice! - b.spotPrice!)[0];
      return [{type,name,vram,listedProviders:listed.map(g => g.provider),bestPrice:best ? {provider:best.provider,price:best.price,region:best.region,availability:best.availability} : null,
        bestSpotPrice:spot ? {provider:spot.provider,price:spot.spotPrice,region:spot.region,availability:spot.spotAvailability} : null,
        ...(provider === 'gcp' && gcpReservationModels.has(type) && !best && !spot ? {
          purchaseNote: { text: 'Reservation or commitment required', source: gcpPurchaseOptionsUrl },
        } : {}),
        providerCount:new Set(rows.map(o => o.provider)).size}];
    }) };
  });
  app.get('/gpus/:type',read,async r => {
    const {type} = validate(z.object({type:z.string()}),r.params);
    const providers = (await options(r.query)).filter(o => o.type === type);
    const model = models.get(type) ?? (providers[0] && {name:type.toUpperCase(),vram:providers[0].vram});
    if (!model) throw new ApiError('NOT_FOUND','Unknown GPU type');
    return {type,...model, listings:publishedHardware.filter(g => g.models.some(m => m.type === type)).map(g => ({provider:g.provider, source:g.source, models:g.models.filter(m => m.type === type)})), providers};
  });
  app.get('/providers',read,async r => {
    validate(z.object({}).strict(),r.query);
    const all = await options({});
    return {providers:cloudProvider.options.map(provider => {
      const rows = all.filter(o => o.provider === provider);
      return { provider, gpus:[...new Set(rows.map(o => o.type))], status:rows.some(o => !o.stale) ? 'current' : rows.length ? 'stale' : 'no-data',
        executionConfigured: provider === 'aws' ? !!aws : market.pools.some(p => p.provider === provider) };
    })};
  });
  app.get('/pricing', { onRequest: authorize(db, 'pricing:read', true) }, async r => {
    validate(z.object({}).strict(), r.query);
    return { ...response.parse(await pricing(db, aws)), offers:await options({}), currency:'USD', priceUnit:'GPU-hour' };
  });
}
