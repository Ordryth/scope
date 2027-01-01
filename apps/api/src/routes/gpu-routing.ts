import { createHash } from 'node:crypto';
import { and, eq, ne, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cloudConnections, deployments, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { executorConfig, immutableImage, type Connection } from '../services/connections.js';
import { runnerProfile, runnerOnline } from '../services/runner-profile.js';
import { awsInstance } from '../market/config.js';
import { connectedSpotPrices } from '../services/aws-spot.js';

async function poolOffers(c: Connection) {
  const base = {connection_id:c.id, provider:c.provider, region:c.region};
  if (c.provider !== 'aws') {
    if (!runnerOnline(c)) throw Error('Runner offline');
    const p = runnerProfile.parse(c.runnerProfile);
    return [{...base, gpu_type:p.gpu, gpu_count:p.cards, vram_gb:p.vram, instance_type:p.instanceType,
      price_per_hour:p.hourlyMicros / 1e6, spot:false, availability:'available', source:'verified runner rate'}];
  }
  const cfg = await executorConfig(c);
  const spots = cfg.pools.filter(p => p.spot && cfg.spotCheckpointRecovery);
  const types = spots.map(awsInstance).filter((s): s is string => !!s);
  const rates = types.length ? await connectedSpotPrices(c.region,types).catch(() => new Map<string,number>()) : new Map<string,number>();
  return cfg.pools.filter(p => !p.spot || cfg.spotCheckpointRecovery).map(p => {
    const instance = awsInstance(p);
    const hourly = p.spot ? rates.get(instance ?? '') : undefined;
    return {...base,gpu_type:p.gpu,gpu_count:p.cards,vram_gb:p.vram,instance_type:instance,
      price_per_hour:p.spot ? hourly === undefined ? null : hourly / p.cards : p.hourlyMicros / 1e6,
      spot:!!p.spot,availability:'unknown',source:p.spot ? 'AWS regional spot quote' : 'configured Batch pool rate'};
  });
}

export function registerGpuRouting(app: FastifyInstance, db: Database) {
  app.get('/gpu-offers',{onRequest:authorize(db,'jobs:read')},async req => {
    const connections = await db.select().from(cloudConnections).where(and(
      eq(cloudConnections.orgId,req.orgId),eq(cloudConnections.status,'verified'),isNull(cloudConnections.removedAt)));
    const batches = await Promise.allSettled(connections.map(poolOffers));
    return {offers:batches.map(b => b.status === 'fulfilled' ? b.value : []).flat(),
      unavailable_connections:connections.filter((_,i) => batches[i]?.status === 'rejected').map(c => c.id)};
  });
  app.post('/gpu-jobs/prepare',{onRequest:authorize(db,'jobs:write')},async req => {
    const spec = validate(z.object({image:z.string().max(2048).regex(immutableImage),
      cards:z.number().int().min(1).max(256),timeout:z.number().int().min(1).max(86400),
      min_vram:z.number().int().min(0).max(2048)}).strict(),req.body);
    const slug = 'gpu-job:' + createHash('sha256').update(JSON.stringify(spec)).digest('hex');
    return db.transaction(async tx => {
      await tx.insert(deployments).values({orgId:req.orgId,slug,name:spec.image.split('@')[0]!.slice(0,255),
        containerImage:spec.image,gpuType:'auto',gpuCount:spec.cards,timeoutSeconds:spec.timeout,
        minVramGb:spec.min_vram || null,minWorkers:0,maxWorkers:1}).onConflictDoNothing();
      const [d] = await tx.select().from(deployments).where(and(eq(deployments.orgId,req.orgId),eq(deployments.slug,slug),ne(deployments.status,'deleted')));
      if (!d || d.status !== 'active' || d.containerImage !== spec.image || d.timeoutSeconds !== spec.timeout ||
        d.gpuCount !== spec.cards || (d.minVramGb ?? 0) !== spec.min_vram)
        throw new ApiError('CONFLICT','Prepared deployment was changed. Select a workspace deployment.');
      return {id:'dep_' + d.id};
    });
  });
}
