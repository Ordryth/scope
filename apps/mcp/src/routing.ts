import { Api, ApiError } from '@scope/cli/dist/api.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pinImage } from './image.js';

export const preferences = {
  budget_limit_per_job:z.number().positive().max(1000000),
  budget_limit_daily:z.number().positive().max(1000000),
  default_strategy:z.enum(['cheapest','fastest','reliable']),
  allow_spot:z.boolean(),
  preferred_regions:z.array(z.string().min(1).max(80)).max(30),
  min_gpu_vram:z.number().int().nonnegative().max(2048),
  auto_terminate_after_minutes:z.number().int().min(1).max(1440),
};
const prefs = z.object(preferences).partial();
export async function settings(api: Api) {
  const saved = await api.request('/gpu-preferences').catch(e => {
    if (e instanceof ApiError && e.status === 404) return {};
    throw e;
  });
  return { budget_limit_per_job:10, budget_limit_daily:100, default_strategy:'cheapest' as const,
    allow_spot:true, min_gpu_vram:0, preferred_regions:[] as string[], auto_terminate_after_minutes:60, ...prefs.parse(saved) };
}
export interface Offer {
  connection_id:string; provider:string; region:string; gpu_type:string; gpu_count:number; vram_gb:number;
  price_per_hour:number|null; spot:boolean; availability:string; instance_type?:string; source:string;
}
export interface Filters { gpu_type?:string; gpu_count?:number; min_vram?:number; max_price?:number; provider?:string }
interface RegionalPrice {
  provider:string;region:string;type:string;cards:number;vram:number;instanceType:string;
  price:number|null;spotPrice:number|null;availability:string;spotAvailability:string;stale:boolean;source:string;updatedAt:string;
}
export async function marketOffers(api:Api, filters:Filters) {
  const [{offers},{connections}] = await Promise.all([
    api.request<{offers:RegionalPrice[]}>('/pricing'),
    api.request<{connections:{provider:string;status:string}[]}>('/cloud-connections'),
  ]);
  const configured = new Set(connections.filter(c=>c.status==='verified').map(c=>c.provider));
  return offers.filter(o=>configured.has(o.provider) && !o.stale && matchGpu(filters.gpu_type,o.type) &&
    o.cards >= (filters.gpu_count ?? 1) && o.vram >= (filters.min_vram ?? 0) &&
    (!filters.provider || filters.provider==='all' || o.provider===filters.provider.replace('lambda_labs','lambda')))
    .flatMap(o=>[false,true].flatMap(spot=>{
      const rate = spot ? o.spotPrice : o.price;
      if (rate===null || rate*(filters.gpu_count ?? 1) > (filters.max_price ?? Infinity)) return [];
      return [{provider:o.provider,region:o.region,gpu_type:o.type,gpu_count:o.cards,vram_gb:o.vram,
        instance_type:o.instanceType,price_per_hour:rate,spot,availability:spot ? o.spotAvailability : o.availability,
        source:o.source,quoted_at:o.updatedAt}];
    })).sort((a,b)=>a.price_per_hour-b.price_per_hour);
}
export function matchGpu(query: string | undefined, model: string) {
  const wanted = query?.trim().toLowerCase();
  return !wanted || wanted === 'any' || wanted === 'auto' || wanted === model ||
    (['a100','v100'].includes(wanted) && model.startsWith(wanted + '-'));
}
export async function connectedOffers(api: Api, filters: Filters) {
  const {offers,unavailable_connections} = await api.request<{offers:Offer[]; unavailable_connections:string[]}>('/gpu-offers');
  const cards = filters.gpu_count ?? 1;
  const matches = offers.filter(o => matchGpu(filters.gpu_type,o.gpu_type) && o.vram_gb >= (filters.min_vram ?? 0) &&
    (o.provider === 'aws' ? o.gpu_count >= cards : filters.gpu_count === undefined || o.gpu_count === cards) &&
    (!filters.provider || ['all','cheapest'].includes(filters.provider) || o.provider === filters.provider.replace('lambda_labs','lambda')) &&
    (filters.max_price === undefined || (o.price_per_hour !== null && o.price_per_hour * cards <= filters.max_price)));
  matches.sort((a,b) => (a.price_per_hour ?? Infinity) - (b.price_per_hour ?? Infinity));
  return {matches,unavailable_connections};
}
export async function priceComparison(api: Api, filters: Filters) {
  try {
    return {basis:'verified connection rates',...await connectedOffers(api,filters)};
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
    return {basis:'regional marketplace quotes; workspace capacity unverified',
      matches:await marketOffers(api,filters),unavailable_connections:[]};
  }
}
export const runSchema = {
  image:z.string().min(1).max(2048).optional().describe('Approved digest-pinned container image. Alternatively supply deployment_name.'),
  deployment_name:z.string().min(1).optional(),
  command:z.array(z.string().max(2048)).min(1).max(64).optional(),
  input:z.record(z.string(),z.unknown()).default({}),
  gpu_type:z.string().min(1).default('any'), gpu_count:z.number().int().min(1).max(256).optional(),
  provider:z.string().min(1).default('cheapest'), timeout_minutes:z.number().int().min(1).max(1440).optional(),
  request_id:z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  preview:z.boolean().default(false).describe('Only compare eligible estimates; do not start a job.'),
};
interface Quote { estimatedCostUsd:number; estimatedSeconds:number; coldStartSeconds:number; gpuType:string; isSpot:boolean }
export async function routedJob(api: Api,args:z.output<z.ZodObject<typeof runSchema>>) {
  if (Boolean(args.image) === Boolean(args.deployment_name)) throw Error('Supply an image or a deployment name.');
  const pref = await settings(api);
  let id: string;
  let cards = args.gpu_count ?? 1;
  let timeout = (args.timeout_minutes ?? pref.auto_terminate_after_minutes) * 60;
  let minVram = pref.min_gpu_vram;
  let type = args.gpu_type;
  if (args.deployment_name) {
    const resolved = await api.resolve(args.deployment_name);
    const d = await api.request<{gpuCount:number; gpuType:string; timeoutSeconds:number; minVramGb:number|null}>('/deployments/' + resolved.id);
    if (args.gpu_count && args.gpu_count !== d.gpuCount || args.timeout_minutes && timeout !== d.timeoutSeconds)
      throw Error('To change card count or timeout for this run, supply the image digest instead of the deployment name.');
    id = resolved.id; cards = d.gpuCount; timeout = d.timeoutSeconds;
    if (timeout > pref.auto_terminate_after_minutes*60) throw Error('Deployment timeout exceeds the workspace GPU runtime preference.');
    minVram = Math.max(minVram,d.minVramGb ?? 0);
    if (type === 'any') type = d.gpuType;
  } else {
    const image = await pinImage(args.image!);
    id = (await api.request<{id:string}>('/gpu-jobs/prepare','POST',{image,cards,timeout,min_vram:minVram})).id;
  }
  const inventory = await connectedOffers(api,{gpu_type:type,gpu_count:cards,min_vram:minVram,provider:args.provider});
  const seen = new Set<string>();
  const candidates = inventory.matches.filter(o => {
    const key = [o.connection_id,o.gpu_type,o.spot].join('/');
    if (seen.has(key) || o.availability === 'unavailable' || (o.spot && (!pref.allow_spot || pref.default_strategy === 'reliable'))) return false;
    seen.add(key); return true;
  });
  async function quote(o:Offer) {
    const options = {gpuType:o.gpu_type,allowSpot:o.spot,spotOnly:o.spot,onDemandFallback:!o.spot,
      command:args.command,maxCostUsd:pref.budget_limit_per_job,maxDailyCostUsd:pref.budget_limit_daily};
    const body = {deploymentId:id,connectionId:o.connection_id,input:args.input,options};
    const estimate = await api.request<{estimates:Quote[];reservedCostUsd?:string}>('/jobs/estimate','POST',body);
    const q = estimate.estimates.find(q => q.gpuType === o.gpu_type && q.isSpot === o.spot && Number.isFinite(q.estimatedCostUsd));
    if (!q) throw Error('No matching provider quote.');
    return {o,q,body,reserved:estimate.reservedCostUsd};
  }
  const eligible:Awaited<ReturnType<typeof quote>>[] = [];
  const skipped:{connection_id:string;reason:string}[] = [];
  for (let i=0;i<candidates.length;i+=4) {
    await Promise.all(candidates.slice(i,i+4).map(async o => {
      try {eligible.push(await quote(o));}
      catch(e) {skipped.push({connection_id:o.connection_id,reason:e instanceof Error ? e.message : 'Quote unavailable'});}
    }));
  }
  const rank = (e:typeof eligible[number]) => pref.default_strategy === 'fastest' ? e.q.estimatedSeconds + e.q.coldStartSeconds : e.q.estimatedCostUsd;
  eligible.sort((a,b) => rank(a)-rank(b) || Number(pref.preferred_regions.includes(b.o.region))-Number(pref.preferred_regions.includes(a.o.region)) ||
    a.o.connection_id.localeCompare(b.o.connection_id));
  const best = eligible[0];
  if (!best) throw Error('No eligible verified GPU connection. ' + skipped.map(s => s.reason).slice(0,3).join(' '));
  const selection = { provider:best.o.provider, region:best.o.region, connection_id:best.o.connection_id, gpu_type:best.q.gpuType,
    spot:best.q.isSpot, estimated_cost_usd:best.q.estimatedCostUsd, reserved_usd:best.reserved, timeout_seconds:timeout,
    request_id:args.request_id ?? randomUUID(), skipped, unavailable_connections:inventory.unavailable_connections };
  if (args.preview) return selection;
  let job;
  try {
    job = await api.request<{id:string;status:string}>('/jobs','POST',best.body,selection.request_id);
  } catch (e) {
    throw Error((e instanceof Error ? e.message : 'Submission failed') + '. For a retry, reuse request_id ' + selection.request_id);
  }
  return {...selection,job_id:job.id,status:job.status};
}
