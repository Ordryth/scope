import { and, asc, eq, isNull } from 'drizzle-orm';
import { calculateCost, calculateCostMicros, getTransitionUpdates } from '@scope/core';
import { gpuPrices, jobs, outputs, spotAttempts, usageRecords, webhookOutbox } from './schema.js';
import type { Database } from './client.js';

type Execution = { gpuType: string; provider: string; region: string };
type Outcome = {
  status: 'completed' | 'failed' | 'cancelled';
  gpuMs: bigint;
  executionToken?: string;
  completedAt?: Date;
  hourlyMicros?: number;
  archive?: { provider?: 'local' | 's3' | 'gcs' | 'blob'; key: string; size: number; checksum?: string };
  notify?: boolean;
  hourlyCents?: number;
  output?: unknown;
  outputUrl?: string;
  error?: string;
  errorCode?: string;
};

/** Claim a queued job exactly once. A cancelled or previously claimed job returns false. */
export async function startJob(db: Database, orgId: string, id: string, execution: Execution) {
  return db.transaction(async tx => {
    const where = and(eq(jobs.id, id), eq(jobs.orgId, orgId));
    const [job] = await tx.select({ status: jobs.status }).from(jobs).where(where).for('update');
    if (job?.status === 'pending') throw new Error('Queue publication is still pending');
    if (job?.status !== 'queued') return false;
    await tx.update(jobs).set({ ...getTransitionUpdates(job.status, 'running'),
      gpuTypeUsed: execution.gpuType, providerUsed: execution.provider, regionUsed: execution.region,
    }).where(where);
    return true;
  });
}

/** Commit a terminal result and its metering record together. A repeated result is idempotent. */
export async function finishJob(db: Pick<Database, 'transaction'>, orgId: string, id: string, result: Outcome) {
  if (result.outputUrl && !['http:', 'https:'].includes(new URL(result.outputUrl).protocol)) throw new Error('Invalid output URL');
  return db.transaction(async tx => {
    const where = and(eq(jobs.id, id), eq(jobs.orgId, orgId));
    const [job] = await tx.select().from(jobs).where(where).for('update');
    if (!job) throw new Error('Job not found');
    if (result.executionToken && job.executionToken !== result.executionToken) throw new Error('Execution ownership changed');
    if(job.errorCode==='DEADLINE_EXCEEDED' && result.status!=='completed') result={...result,status:'failed',errorCode:'DEADLINE_EXCEEDED',error:'Batch deadline expired'};
    if (job.status === result.status) return job;
    if (job.status !== 'running' || !job.gpuTypeUsed) throw new Error('Job is not running');
    const updates = getTransitionUpdates(job.status, result.status, result.completedAt);
    const hourlyMicros = job.providerUsed === 'local' ? 0 : result.hourlyMicros;
    const [price] = hourlyMicros === undefined && result.hourlyCents === undefined
      ? await tx.select().from(gpuPrices).where(eq(gpuPrices.gpuType, job.gpuTypeUsed)) : [];
    const hourlyCents = result.hourlyCents ?? price?.hourlyCents;
    if (hourlyCents === undefined && hourlyMicros === undefined) throw new Error('Missing GPU price');
    await tx.update(spotAttempts).set({gpuMs:result.gpuMs,outcome:result.status,endedAt:result.completedAt ?? new Date()})
      .where(and(eq(spotAttempts.jobId,id),isNull(spotAttempts.endedAt)));
    const attempts=await tx.select().from(spotAttempts).where(eq(spotAttempts.jobId,id)).orderBy(asc(spotAttempts.ordinal));
    const segments=attempts.map(a=>({provider:a.provider,gpu:a.gpu,cost:calculateCostMicros(a.gpuMs ?? 0n,a.hourlyMicros)}));
    const gpuMs=attempts.length ? attempts.reduce((n,a)=>n+(a.gpuMs ?? 0n),0n) : result.gpuMs;
    if(!segments.length) segments.push({provider:job.providerUsed!,gpu:job.gpuTypeUsed,cost:hourlyMicros===undefined
      ?calculateCost(gpuMs,hourlyCents!):calculateCostMicros(gpuMs,hourlyMicros)});
    const cost={...segments[0]!.cost};
    if(segments.length>1){
      cost.gpuSeconds=segments.reduce((n,s)=>n+s.cost.gpuSeconds,0);
      cost.gpuMinutes=cost.gpuSeconds/60;
      for(const k of ['cloudCostUsd','scopeFeeUsd','totalCostUsd'] as const)
        cost[k]=(segments.reduce((n,s)=>n+Math.round(Number(s.cost[k])*1e6),0)/1e6).toFixed(6);
      cost.ratePerSecond=(cost.gpuSeconds ? Number(cost.totalCostUsd)/cost.gpuSeconds : 0).toFixed(6);
    }
    if(attempts.some(a=>a.spot)){
      const comparable=attempts.every(a=>a.demandMicros!==null);
      const baseline=comparable ? Number(attempts.reduce((n,a)=>n+Number(calculateCostMicros(a.gpuMs ?? 0n,a.demandMicros!).totalCostUsd),0).toFixed(6)) : null;
      const lastSpot=attempts.filter(a=>a.spot).at(-1)!;
      Object.assign(cost,{actualCost:Number(cost.totalCostUsd),onDemandWouldBe:baseline,
        saved:baseline ? (100*(1-Number(cost.totalCostUsd)/baseline)).toFixed(1)+'%' : null,
        spotPricePerHour:lastSpot.hourlyMicros*(job.executionGpuCount ?? 1)/1e6,
        onDemandPricePerHour:lastSpot.demandMicros===null?null:lastSpot.demandMicros*(job.executionGpuCount ?? 1)/1e6,
        interruptions:attempts.filter(a=>a.outcome==='interrupted').length,resumedFrom:attempts.at(-1)?.resumedFrom ?? null});
    }
    if (!attempts.length && job.connectionId && job.placement?.spot && job.placement.demandMicros && result.hourlyMicros) {
      const baseline = Number(calculateCostMicros(gpuMs, job.placement.demandMicros).totalCostUsd);
      Object.assign(cost, { actualCost: Number(cost.totalCostUsd), onDemandWouldBe: baseline,
        saved: baseline ? (100 * (1 - Number(cost.totalCostUsd) / baseline)).toFixed(1) + '%' : null,
        spotPricePerHour: result.hourlyMicros * (job.executionGpuCount ?? 1) / 1e6,
        onDemandPricePerHour: job.placement.demandMicros * (job.executionGpuCount ?? 1) / 1e6 });
    }
    const [finished] = await tx.update(jobs).set({
      ...updates, gpuMs, costUsd: cost.totalCostUsd, costBreakdown: cost,
      output: result.output ?? null, outputUrl: result.outputUrl ?? null, error: result.error ?? null, errorCode: result.errorCode ?? null,
    }).where(where).returning();
    if (result.archive) {
      await tx.insert(outputs).values({ jobId: id, storageProvider: result.archive.provider ?? 'local', storagePath: result.archive.key,
        contentType: 'application/x-tar', sizeBytes: BigInt(result.archive.size), checksum: result.archive.checksum });
    }
    if (result.notify && job.webhookUrl) await tx.insert(webhookOutbox).values({ jobId: id });
    await tx.insert(usageRecords).values(segments.map(s=>({
      orgId,jobId:id,provider:s.provider,gpuType:s.gpu,gpuSeconds:s.cost.gpuSeconds,costUsd:s.cost.totalCostUsd,
      cloudCostUsd:s.cost.cloudCostUsd,scopeFeeUsd:s.cost.scopeFeeUsd,
    })));
    return finished!;
  });
}
