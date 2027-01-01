import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { cloudConnections, finishJob, jobs, runnerTasks, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { validate } from '../middleware/validate.js';
import { hasApprovedExample, runnerProfile } from '../services/runner-profile.js';
import { desktopTasks, desktopUpdate, updateRunnerDesktop } from '../services/desktop-runner.js';
import { runSpec } from '../market/launcher.js';
import { sshTasks, sshUpdate, updateSshWorkstation } from '../services/ssh-workstations.js';

const progress = z.object({status:z.enum(['queued','running','completed','failed','cancelled']),
  logs:z.string().max(65536).optional(), gpuMs:z.string().regex(/^\d{1,18}$/).default('0'), error:z.string().max(1000).optional()}).strict();
const signed = z.string().url().max(16384).refine(raw => {
  const u=new URL(raw);
  return u.protocol==='https:' && !u.username && !u.password && !u.port &&
    (u.hostname==='storage.googleapis.com' || ['.storage.googleapis.com','.blob.core.windows.net','.amazonaws.com'].some(s=>u.hostname.endsWith(s)));
},'Expected a signed cloud storage HTTPS URL');
export function registerRunnerProtocol(app:FastifyInstance,db:Database) {
  async function identity(req:FastifyRequest) {
    const {id}=validate(z.object({id:z.string().uuid()}),req.params);
    const token=/^Bearer (scp_runner_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if(!token) throw new ApiError('UNAUTHORIZED','Invalid runner credentials');
    const [c]=await db.select().from(cloudConnections).where(and(eq(cloudConnections.id,id),
      eq(cloudConnections.runnerDigest,createHash('sha256').update(token).digest('hex'))));
    if(!c) throw new ApiError('UNAUTHORIZED','Invalid runner credentials');
    return c;
  }
  app.post('/runners/:id/poll',async req=>{
    const c=await identity(req);
    const {ready,instance,...profile}=validate(runnerProfile.extend({ready:z.boolean(),instance:z.string().uuid()}),req.body);
    if (!hasApprovedExample(profile)) throw new ApiError('BAD_REQUEST', 'firstJobImage must also be listed in trustedImages.');
    const existing=c.runnerProfile as {instance?:string}|null;
    if(existing?.instance && existing.instance!==instance)throw new ApiError('CONFLICT','Restore the original runner database or pair a new connection');
    if(profile.region!==c.region || profile.provider!==c.provider) throw new ApiError('CONFLICT','Runner provider or region differs from the connection');
    if(!c.removedAt) {
      const [updated]=await db.update(cloudConnections).set({runnerProfile:{...profile,instance},status:ready?'verified':'failed',testedAt:new Date()})
        .where(and(eq(cloudConnections.id,c.id),isNull(cloudConnections.removedAt),or(isNull(cloudConnections.runnerProfile),sql`${cloudConnections.runnerProfile}->>'instance' = ${instance}`))).returning({id:cloudConnections.id});
      if(!updated)throw new ApiError('CONFLICT','Connection already paired or disconnected');
    }
    const rows=await db.transaction(async tx=>{
    const tasks=await tx.select({jobId:jobs.id,spec:runnerTasks.spec,state:jobs.status,cancel:runnerTasks.cancelRequested,
      download:runnerTasks.downloadPending,profile:jobs.connectionConfig}).from(runnerTasks).innerJoin(jobs,eq(jobs.id,runnerTasks.jobId))
      .where(and(eq(runnerTasks.connectionId,c.id),eq(jobs.orgId,c.orgId),or(inArray(jobs.status,['running','queued']),eq(runnerTasks.downloadPending,true)))).limit(32).for('update',{of:jobs});
    const first=tasks.filter(t=>t.state==='queued').map(t=>t.jobId);
    if(first.length)await tx.update(jobs).set({providerState:'RECEIVED_BY_RUNNER'}).where(and(inArray(jobs.id,first),eq(jobs.providerState,'WAITING_FOR_RUNNER')));
    return tasks;
    });
    return {tasks:rows, desktops:await desktopTasks(db,c), workstations:await sshTasks(db,c)};
  });
  app.post('/runners/:id/desktops/:desktopId',async req=>{
    const c=await identity(req);
    const {desktopId}=validate(z.object({desktopId:z.string().uuid()}),req.params);
    return updateRunnerDesktop(db,c,desktopId,validate(desktopUpdate,req.body));
  });
  app.post('/runners/:id/workstations/:workstationId',async req=>{
    const c=await identity(req);
    const {workstationId}=validate(z.object({workstationId:z.string().uuid()}),req.params);
    return updateSshWorkstation(db,c,workstationId,validate(sshUpdate,req.body));
  });
  app.post('/runners/:id/jobs/:jobId',async(req,reply)=>{
    const c=await identity(req);
    const {jobId}=validate(z.object({jobId:z.string().uuid()}),req.params);
    const result=validate(z.union([progress,z.object({downloadUrl:signed}).strict()]),req.body);
    await db.transaction(async tx=>{
      const [j]=await tx.select().from(jobs).where(and(eq(jobs.id,jobId),eq(jobs.connectionId,c.id),eq(jobs.orgId,c.orgId))).for('update');
      if(!j) throw new ApiError('NOT_FOUND','Job not found');
      const [task]=await tx.select().from(runnerTasks).where(eq(runnerTasks.jobId,j.id));
      if(!task) throw new ApiError('NOT_FOUND','Runner task not found');
      if('downloadUrl' in result){
        if(j.status!=='completed')throw new ApiError('CONFLICT','Output is unavailable');
        await tx.update(runnerTasks).set({downloadUrl:result.downloadUrl,downloadUpdatedAt:new Date(),downloadPending:false}).where(eq(runnerTasks.jobId,j.id));
        return;
      }
      if(['completed','failed','cancelled'].includes(j.status))return;
      if (result.logs) await tx.update(runnerTasks).set({logTail:result.logs}).where(eq(runnerTasks.jobId,j.id));
      const now=new Date();
      if(result.status==='queued'||result.status==='running'){
        if(j.status==='running' && result.status==='queued')return;
        await tx.update(jobs).set({status:result.status,providerUpdatedAt:now,providerState:result.status.toUpperCase(),
          startedAt:result.status==='running'?j.startedAt??now:null}).where(eq(jobs.id,j.id));
        return;
      }
      const p=runnerProfile.parse(j.connectionConfig), model=runSpec.parse(task.spec);
      const gpuMs=BigInt(result.gpuMs), maxMs=BigInt(model.timeout*p.cards*1000);
      await tx.update(jobs).set({status:'running',startedAt:j.startedAt??new Date(now.getTime()-Number((gpuMs>maxMs?maxMs:gpuMs)/BigInt(p.cards))),
        providerUpdatedAt:now,providerState:result.status.toUpperCase()}).where(eq(jobs.id,j.id));
      await finishJob(tx,c.orgId,j.id,{status:result.status,gpuMs:gpuMs>maxMs?maxMs:gpuMs,hourlyMicros:p.hourlyMicros,
        completedAt:now,notify:true,error:result.error, ...(result.status==='completed'?{
          output:{format:'tar'},outputUrl:new URL('/v1/jobs/job_'+j.id+'/output',process.env.SCOPE_PUBLIC_ORIGIN).href}:{})});
      if(result.status==='completed')await tx.update(runnerTasks).set({downloadPending:true}).where(eq(runnerTasks.jobId,j.id));
    });
    return reply.code(204).send();
  });
}
