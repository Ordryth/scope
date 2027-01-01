import { randomUUID } from 'node:crypto';
import { isFirstDeployment } from './deployment.service.js';
import { verifiedProfile } from './runner-profile.js';
import { z } from 'zod';
import { calculateCostMicros } from '@scope/core';
import { jobs, runnerTasks, type Database, type deployments } from '@scope/db';
import { ApiError, type submitRequest } from '@scope/shared';
import type { Connection } from './connections.js';
import { reserveWorkspace } from './workspace-budget.js';
import { checkMemberBudget } from './team-usage.js';
import { runSpec } from '../market/launcher.js';

type Options = z.output<typeof submitRequest>['options'];
type Deployment = typeof deployments.$inferSelect;
export function runnerQuote(c: Connection, d: Deployment, o: Options) {
  const p = verifiedProfile(c);
  if (!p.trustedImages.includes(d.containerImage))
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
  return {p,rate,cost,quote:{recommendation:'balanced',estimates, reservedCostUsd:cost.totalCostUsd, attempts:1}};
}
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
export async function submitRunner(tx:Tx,c:Connection,d:Deployment,body:z.output<typeof submitRequest>,userId?:string|null) {
  const {p,rate,cost}=runnerQuote(c,d,body.options);
  await reserveWorkspace(tx,c.orgId,cost.totalCostUsd,body.options.maxCostUsd,body.options.maxDailyCostUsd);
  await checkMemberBudget(tx,c.orgId,userId,Number(cost.totalCostUsd));
  const id=randomUUID();
  const env:Record<string,string>={...d.envVars};
  for(const [name,value] of Object.entries(body.input)) if(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    env['SCOPE_INPUT_'+name]=typeof value==='string'?value:JSON.stringify(value);
  Object.assign(env,{SCOPE_JOB_INPUT:JSON.stringify(body.input),SCOPE_JOB_ID:'job_'+id,SCOPE_JOB_ATTEMPT:'1'});
  if(Buffer.byteLength(JSON.stringify(env))>12000)throw new ApiError('BAD_REQUEST','Job environment exceeds 12 KiB');
  // RunPod replaces the image entrypoint with its output supervisor.
  const command = body.options.command ?? (p.provider === 'runpod' && isFirstDeployment(d)
    ? ['python3', '/smoke.py'] : undefined);
  const spec=runSpec.parse({id,org:c.orgId,image:d.containerImage,env,command,
    maxHourlyMicros:p.hourlyMicros,timeout:d.timeoutSeconds,gpu:p.gpu,cards:p.cards});
  await tx.insert(jobs).values({id,orgId:c.orgId,userId,deploymentId:d.id,connectionId:c.id,connectionConfig:p,status:'queued',
    queuedAt:new Date(),providerState:'WAITING_FOR_RUNNER',input:body.input,priority:body.priority,options:body.options,
    webhookUrl:body.webhookUrl,reservedUsd:cost.totalCostUsd,executionGpuCount:p.cards,gpuTypeUsed:p.gpu,providerUsed:p.provider,
    regionUsed:p.region,maxAttempts:1,placement:{provider:p.provider,region:p.region,gpu:p.gpu,instanceType:p.instanceType,
    pricePerHour:rate,spot:false,quotedAt:new Date().toISOString(),vsAws:null,vsBestAlternative:null}});
  await tx.insert(runnerTasks).values({jobId:id,connectionId:c.id,spec});
  return id;
}
