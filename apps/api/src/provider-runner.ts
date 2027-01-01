import { initDesktopRecovery, expireLocalDesktops } from './market/desktop-recovery.js';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { cloudRuns, createDatabase, deployments, jobs, organizations } from '@scope/db';
import { desktopConfig } from '@scope/desktop';
import { remotePool } from './market/config.js';
import { artifactUrl } from './market/artifacts.js';
import { podRate } from './market/providers/runpod.js';
import { azurePoolCapacity, azureDesktopDisk } from './market/providers/azure.js';
import { kubectl } from './market/providers/coreweave.js';
import { coreweaveCapacity, gcpCapacity } from './market/inventory.js';
import { lambdaHeaders, lambdaApi, json } from './market/feeds.js';
import { pollCloud, type SavedSpec } from './market/lifecycle.js';
import { objectKey, runSpec } from './market/launcher.js';
import { desktopTask } from './services/desktop-runner.js';
import { syncDesktop } from './market/runner-desktop.js';
import { hasApprovedExample, runnerProfile, runnerProviders } from './services/runner-profile.js';
import { sshTask } from './services/ssh-workstations.js';
import { sshMachineConfig } from './market/ssh-machines.js';
import { expireSshWorkstations, initSshRecovery, syncSshWorkstation } from './market/runner-ssh.js';

const args = process.argv.slice(2);
const checkOnly = args[0] === '--check';
if (checkOnly) args.shift();
const read = (path: string) => JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const pair = z.object({origin:z.string().url().startsWith('https://'),connectionId:z.string().uuid(),
  token:z.string().regex(/^scp_runner_[A-Za-z0-9_-]{43}$/),provider:runnerProviders,region:z.string()}).parse(read(args[0]??'pairing.json'));
const configFile = read(args[1] ?? 'runner.json');
if (JSON.stringify(configFile).includes('YOUR_') || configFile?.hourlyMicros == null)
  throw Error('Edit runner.json before starting. Replace YOUR_ placeholders and set hourlyMicros to the USD rate per GPU-hour multiplied by 1,000,000.');
const config = z.object({pool:remotePool,hourlyMicros:z.number(),vram:z.number(),desktop:desktopConfig.optional(),
  workstation:sshMachineConfig.optional(),firstJobImage:runnerProfile.shape.firstJobImage,trustedImages:runnerProfile.shape.trustedImages}).parse(configFile);
const pool=config.pool;
if(pool.spot || pool.provider!==pair.provider || pool.region!==pair.region) throw Error('Configure an on-demand pool matching the pairing file.');
if (config.workstation && config.workstation.provider !== pool.provider) throw Error('Workstation provider must match the pool.');
// GCP and Kubernetes request the disk when creating a workload. Fixed pools
// declare their disk size in runner.json.
let desktop = config.desktop ?? (['gcp','coreweave'].includes(pool.provider) ? {images:{},diskGb:100} : undefined);
const profile = runnerProfile.parse({provider:pool.provider,region:pool.region,instanceType:pool.instanceType,gpu:pool.gpu,
  desktop:pool.provider === 'runpod' ? undefined : desktop, cards:pool.cards,vram:config.vram,hourlyMicros:config.hourlyMicros,trustedImages:config.trustedImages,firstJobImage:config.firstJobImage,
  workstation:config.workstation && { diskGb:config.workstation.diskGb },
  // Only these public fields are sent to SCOPE.
});
if (!hasApprovedExample(profile)) throw Error('firstJobImage must also be listed in trustedImages.');
const api = new URL('/v1/runners/'+pair.connectionId, pair.origin).href;
async function post(path:string,body:unknown) {
  const response=await fetch(api+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{Authorization:'Bearer '+pair.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok) throw Error('SCOPE returned HTTP '+response.status);
  return response.status===204?null:response.json();
}
async function checkProvider() {
  if(pool.provider==='runpod') {
    const rate = await podRate(pool);
    if (rate === undefined || Math.round(rate * 1e6) > config.hourlyMicros) return false;
    profile.hourlyMicros = Math.round(rate * 1e6);
    return true;
  }
  if(pool.provider==='gcp') return (await gcpCapacity(pool))!=='unavailable';
  if(pool.provider==='azure') {
    if(!config.desktop){
      const disk=await azureDesktopDisk(pool).catch(()=>undefined);
      desktop=disk?{diskGb:disk,images:{}}:undefined;
      profile.desktop=desktop;
    }
    return (await azurePoolCapacity(pool))!=='unavailable';
  }
  if(pool.provider==='coreweave') {
    // Only enable interactive pods in a namespace prepared for desktop egress.
    const policy=await kubectl(pool,['get','networkpolicy','scope-desktop-egress','-o','json']).catch(()=>'');
    profile.desktop=policy && JSON.parse(policy).spec?.podSelector?.matchLabels?.['scope-desktop']==='true' ? desktop : undefined;
    return (await coreweaveCapacity(pool))!=='unavailable';
  }
  const res=await json<{data:Record<string,{instance_type?:{specs?:{storage_gib?:number}},regions_with_capacity_available:{name:string}[]}>}>(lambdaApi+'/instance-types',{headers:lambdaHeaders()});
  if(!config.desktop){
    const disk=res.data[pool.instanceType]?.instance_type?.specs?.storage_gib;
    desktop=disk&&Number.isSafeInteger(disk)&&disk>0?{diskGb:disk,images:{}}:undefined;
    profile.desktop=desktop;
  }
  return !!res.data[pool.instanceType]?.regions_with_capacity_available.some(r=>r.name===pool.region);
}
if (checkOnly) {
  try {
    if (!await checkProvider()) throw Error('pool unavailable');
  } catch {
    throw Error('Could not verify the ' + pool.provider + ' pool in ' + pool.region +
      '. Check the provider identity, region, GPU type and pool in runner.json.');
  }
  try {
    const key = 'scope-runner-check/' + pair.connectionId;
    await Promise.all([artifactUrl(pool, key), artifactUrl(pool, key, true)]);
  } catch {
    throw Error('Output URL signing failed. Check the configured storage account, bucket and signing permissions.');
  }
  console.info('Verified pool configuration and output URL signing for', pool.provider, 'in', pool.region);
  process.exit(0);
}
const taskSchema=z.object({jobId:z.string().uuid(),spec:runSpec,state:z.string(),cancel:z.boolean(),download:z.boolean(),profile:runnerProfile});
if(!process.env.DATABASE_URL)throw Error('Set DATABASE_URL to a dedicated local runner database.');
const database=createDatabase(process.env.DATABASE_URL), db=database.db;
await initDesktopRecovery(db);
await initSshRecovery(db);
const instance=await db.transaction(async tx=>{
  await tx.execute(sql`SELECT pg_advisory_xact_lock(53818721)`);
  await tx.execute(sql`CREATE TABLE IF NOT EXISTS scope_runner_identity (singleton boolean PRIMARY KEY CHECK(singleton), connection_id uuid NOT NULL, instance_id uuid NOT NULL)`);
  await tx.execute(sql`INSERT INTO scope_runner_identity VALUES(true,${pair.connectionId},${randomUUID()}) ON CONFLICT DO NOTHING`);
  const [row]=await tx.execute(sql`SELECT connection_id,instance_id FROM scope_runner_identity WHERE singleton`);
  if(row?.connection_id!==pair.connectionId)throw Error('Use one dedicated persistent database per paired connection');
  return String(row.instance_id);
});
async function sync(task:z.infer<typeof taskSchema>){
  const s=task.spec,path='/jobs/'+s.id;
  if(s.id!==task.jobId)throw Error('Inconsistent job ID');
  const [j]=await db.select().from(jobs).where(eq(jobs.id,s.id));
  if(j && (j.orgId!==s.org || j.providerUsed!==pair.provider))throw Error('Wrong local database for this connection');
  if(!j){
    if(task.state==='completed')throw Error('Restore the runner database to renew this output link');
    if(task.cancel){await post(path,{status:'cancelled'});return;}
    if(!config.trustedImages.includes(s.image) || s.gpu!==pool.gpu || s.cards!==pool.cards ||
      task.profile.instanceType!==pool.instanceType || task.profile.hourlyMicros<profile.hourlyMicros){
      await post(path,{status:'failed',error:'Job does not match current runner settings'});return;
    }
    await db.transaction(async tx=>{
      await tx.insert(organizations).values({id:s.org,name:'Paired runner workspace'}).onConflictDoNothing();
      await tx.insert(deployments).values({id:s.id,orgId:s.org,name:'Runner job',slug:s.id,containerImage:s.image,gpuType:pool.gpu,
        gpuCount:s.cards,timeoutSeconds:s.timeout}).onConflictDoNothing();
      await tx.insert(jobs).values({id:s.id,orgId:s.org,deploymentId:s.id,status:'queued',queuedAt:new Date(),executionGpuCount:s.cards,
        providerUsed:pool.provider,gpuTypeUsed:pool.gpu,regionUsed:pool.region,placement:{provider:pool.provider,region:pool.region,gpu:pool.gpu,
        spot:false,instanceType:pool.instanceType,pricePerHour:task.profile.hourlyMicros*s.cards/1e6,quotedAt:new Date().toISOString(),vsAws:null,vsBestAlternative:null}}).onConflictDoNothing();
      await tx.insert(cloudRuns).values({jobId:s.id,poolId:pair.connectionId,spec:{pool,model:s}}).onConflictDoNothing();
    });
    return;
  }
  if(task.download && j.status==='completed'){
    const [run]=await db.select().from(cloudRuns).where(and(eq(cloudRuns.jobId,s.id),eq(cloudRuns.poolId,pair.connectionId)));
    if(!run)throw Error('Missing local artifact record');
    const saved=run.spec as SavedSpec;
    await post(path,{downloadUrl:await artifactUrl(saved.pool,objectKey(saved.model))});return;
  }
  if(task.cancel && (j.status==='queued'||j.status==='running'))
    await db.update(cloudRuns).set({cancelRequested:true,nextPollAt:new Date()}).where(eq(cloudRuns.jobId,s.id));
  const [capture]=['completed','failed','cancelled'].includes(j.status)
    ? await db.select({logs:cloudRuns.logTail}).from(cloudRuns).where(eq(cloudRuns.jobId,j.id)) : [];
  await post(path,{status:j.status,logs:capture?.logs ?? undefined,gpuMs:String(j.gpuMs??0),...(j.error?{error:j.error.slice(0,1000)}:{})});
}
console.info('Polling SCOPE for',pair.provider,'jobs in',pair.region);
let stopped=false,lastCheck=0,ready=false;
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>{stopped=true;});
try{
  while(!stopped){
    // Reconcile and release already accepted provider resources even if SCOPE is offline.
    await expireLocalDesktops(db,()=>console.error('Desktop cleanup deferred')).catch(()=>console.error('Local desktop ledger unavailable'));
    await expireSshWorkstations(db,()=>console.error('Workstation cleanup deferred')).catch(()=>console.error('Local workstation ledger unavailable'));
    await pollCloud(db,()=>console.error('Provider reconciliation deferred'),pair.connectionId).catch(()=>console.error('Local database unavailable'));
    try{
      if(Date.now()-lastCheck>60000){
        try{ready=await checkProvider();}catch{ready=false;}
        if(!ready)console.error('Pool check failed. Check provider credentials, region and available GPU capacity.');
        lastCheck=Date.now();
      }
      const response=z.object({tasks:z.array(taskSchema),desktops:z.array(desktopTask).default([]),
        workstations:z.array(sshTask).default([])}).parse(await post('/poll',{...profile,ready,instance}));
      for (const task of response.workstations) {
        try { await syncSshWorkstation(db,task,pool,config.workstation,config.hourlyMicros,post); }
        catch { console.error('Workstation synchronization deferred',task.id); }
      }
      for(const task of response.desktops){
        try{
          await db.transaction(async tx=>{
            const [lock]=await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended(${task.id},0)) as acquired`);
            if(lock?.acquired) await syncDesktop(db,task,pool,profile.desktop,config.hourlyMicros,pair.origin,post);
          });
        }catch{console.error('Desktop synchronization deferred',task.id);}
      }
      for(const task of response.tasks){
        try{await sync(task);}catch(e){console.error('Job synchronization deferred',task.jobId,e instanceof Error && /^SCOPE returned HTTP \d+$/.test(e.message)?e.message:'');}
      }
    }catch(e){console.error(e instanceof Error && /^SCOPE returned HTTP \d+$/.test(e.message)?e.message:'Runner heartbeat deferred');}
    if(!stopped)await sleep(5000);
  }
}finally{await database.close();}
