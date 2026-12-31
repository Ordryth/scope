import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { calculateCostMicros } from '@scope/core';
import { jobs, runnerTasks, type Database, type deployments } from '@scope/db';
import { ApiError, gpuType, type submitRequest } from '@scope/shared';
import type { Connection } from './connections.js';
import { reserveWorkspace } from './connected-submit.js';
import { runSpec } from '../market/launcher.js';

export const runnerProviders = z.enum(['gcp', 'azure', 'coreweave', 'lambda', 'runpod']);
export const runnerProfile = z.object({
  provider: runnerProviders, region: z.string().min(1).max(80),
  instanceType: z.string().min(1).max(160), gpu: gpuType.exclude(['auto']),
  cards: z.number().int().min(1).max(128), vram: z.number().positive().max(4096),
  hourlyMicros: z.number().int().positive().max(1000000000),
  trustedImages: z.array(z.string().max(512).regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/)).min(1).max(100),
}).strict();
type Options = z.output<typeof submitRequest>['options'];
type Deployment = typeof deployments.$inferSelect;
export function runnerOnline(c: Connection) {
  return !!c.testedAt && Date.now() - c.testedAt.getTime() < 120000;
}
export function runnerQuote(c: Connection, d: Deployment, o: Options) {
  if (c.status !== 'verified' || !runnerOnline(c)) throw new ApiError('CONFLICT','The provider runner is offline. Start the paired runner and test the connection.');
  const p = runnerProfile.strip().parse(c.runnerProfile);
  if (p.provider !== c.provider || p.region !== c.region || !p.trustedImages.includes(d.containerImage))
    throw new ApiError('CONFLICT','The model image must be approved by this provider runner.');
  if ((d.gpuType && d.gpuType !== 'auto' && d.gpuType !== p.gpu) || d.gpuCount !== p.cards || (d.minVramGb ?? 0) > p.vram)
    throw new ApiError('CONFLICT','Select a deployment matching this runner’s GPU model, card count and memory.');
  if (o.mode === 'spot' || o.mode === 'batch' || o.spotOnly || (o.allowSpot && !o.onDemandFallback) ||
      (o.allowedProviders && !o.allowedProviders.includes(p.provider)) || (o.allowedRegions && !o.allowedRegions.includes(p.region)))
    throw new ApiError('CONFLICT','This connection provides on-demand execution in its configured region.');
  const rate = p.hourlyMicros * p.cards / 1e6;
  const cost = calculateCostMicros(BigInt(d.timeoutSeconds * p.cards * 1000),p.hourlyMicros);
  if ((o.maxPricePerHour !== undefined && rate > o.maxPricePerHour) || (o.maxCostUsd !== undefined && Number(cost.totalCostUsd) > o.maxCostUsd))
    throw new ApiError('CONFLICT','This runner exceeds the job budget.');
  const estimates = ['balanced','cheapest','fastest'].map(option => ({option,provider:p.provider,region:p.region,gpuType:p.gpu,
    isSpot:false,estimatedSeconds:d.timeoutSeconds,estimatedCostUsd:Number(cost.totalCostUsd),cloudCostUsd:cost.cloudCostUsd,
    scopeFeeUsd:cost.scopeFeeUsd,coldStartSeconds:0,confidence:0, basis:'timeout ceiling at runner-configured rate'}));
  return {p,rate,cost,quote:{recommendation:'balanced',estimates}};
}
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export async function submitRunner(tx:Tx,c:Connection,d:Deployment,body:z.output<typeof submitRequest>) {
  const {p,rate,cost}=runnerQuote(c,d,body.options);
  await reserveWorkspace(tx,c.orgId,cost.totalCostUsd,body.options.maxCostUsd,body.options.maxDailyCostUsd);
  const id=randomUUID();
  const env:Record<string,string>={...d.envVars};
  for(const [name,value] of Object.entries(body.input)) if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    env['SCOPE_INPUT_'+name]=typeof value==='string'?value:JSON.stringify(value);
  Object.assign(env,{SCOPE_JOB_INPUT:JSON.stringify(body.input),SCOPE_JOB_ID:'job_'+id,SCOPE_JOB_ATTEMPT:'1'});
  if(Buffer.byteLength(JSON.stringify(env))>12000)throw new ApiError('BAD_REQUEST','Job environment exceeds 12 KiB');
  const spec=runSpec.parse({id,org:c.orgId,image:d.containerImage,env,command:body.options.command,
    maxHourlyMicros:p.hourlyMicros,timeout:d.timeoutSeconds,gpu:p.gpu,cards:p.cards});
  await tx.insert(jobs).values({id,orgId:c.orgId,deploymentId:d.id,connectionId:c.id,connectionConfig:p,status:'queued',
    queuedAt:new Date(),providerState:'WAITING_FOR_RUNNER',input:body.input,priority:body.priority,options:body.options,
    webhookUrl:body.webhookUrl,reservedUsd:cost.totalCostUsd,executionGpuCount:p.cards,gpuTypeUsed:p.gpu,providerUsed:p.provider,
    regionUsed:p.region,maxAttempts:1,placement:{provider:p.provider,region:p.region,gpu:p.gpu,instanceType:p.instanceType,
    pricePerHour:rate,spot:false,quotedAt:new Date().toISOString(),vsAws:null,vsBestAlternative:null}});
  await tx.insert(runnerTasks).values({jobId:id,connectionId:c.id,spec});
  return id;
}
