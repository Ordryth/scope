import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { apiKeys, createDatabase, organizations, deployments, jobs, cloudConnections, batchRuns, spotAttempts, outputs, usageRecords, finishJob, queueOutbox } from '@scope/db';
import { submitRequest } from '@scope/shared';
import { jobService } from '../dist/services/job.service.js';
import { advanceBatchJob } from '../dist/services/batch-lifecycle.js';
import { AwsProvider } from '../dist/services/aws-provider.js';
import { schedule } from '../dist/market/scheduler.js';
import { checkpointObjects } from '../dist/market/artifacts.js';
import { jobProvider } from '../dist/services/connections.js';
import { estimateConnected } from '../dist/services/connected-submit.js';
import { deploymentService, prepareFirstDeployment } from '../dist/services/deployment.service.js';
import { buildServer } from '../dist/server.js';

const spot = vi.hoisted(() => ({ quota: false, price: 0.25, recovery: true }));
vi.mock('../dist/services/aws-spot.js', async (original) => ({
  ...(await original()),
  connectedSpotPrices: async () => spot.price ? new Map([['g5.xlarge', spot.price]]) : new Map(),
}));
vi.mock('../dist/market/artifacts.js', async original => ({
  ...(await original()),
  checkpointObjects: vi.fn(async (_store, prefix) => [prefix + 'checkpoint-1700000000001.tar.gz']),
  checkpointReadUrl: async () => 'https://example.org/checkpoint',
}));
const image = 'registry.example/model@sha256:' + 'a'.repeat(64);
vi.mock('../dist/services/connections.js', async (original) => ({
  ...(await original()),
  executorConfig: async () => ({
    region: 'us-east-1',
    registry: 'registry.example',
    spotCheckpointRecovery: spot.recovery,
    bucket: 'results',
    logGroup: 'group',
    callbackQueue: 'https://sqs.example.org',
    callbackEndpoint: 'https://callback.example.org',
    trustedImages: ['registry.example/model@sha256:' + 'a'.repeat(64)],
    firstJobImage: 'registry.example/model@sha256:' + 'a'.repeat(64),
    pools: [true, false].map((spot) => ({
      gpu: 'a10g',
      instanceType: 'g5.xlarge',
      cards: 1,
      vram: 24,
      spot,
      queue: spot ? 'spot-queue' : 'demand-queue',
      definition: 'definition',
      dispatch: 'dispatch',
      hourlyMicros: 1000000,
    })),
  }),
  quotaCheck: async (_region, _instance, isSpot) => ({
    limit: isSpot && !spot.quota ? 0 : 96,
    required: 4,
    available: !isSpot || spot.quota,
  }),
}));
describe.skipIf(!process.env.DATABASE_URL)('customer-funded admission', () => {
  let db, org, dep, conn, service;
  beforeAll(async () => {
    db = createDatabase(process.env.DATABASE_URL);
    [org] = await db.db
      .insert(organizations)
      .values({ name: 'Quota test', requiresConnection: true })
      .returning();
    [dep] = await db.db
      .insert(deployments)
      .values({ name: 'GPU test', slug: 'gpu', containerImage: image, orgId: org.id, gpuType: 'a10g' })
      .returning();
    [conn] = await db.db
      .insert(cloudConnections)
      .values({
        name: 'test',
        account: '111111111111',
        roleArn: 'arn:aws:iam::111111111111:role/scope-customer/test',
        region: 'us-east-1',
        status: 'verified',
        orgId: org.id,
      })
      .returning();
    service = jobService(db.db, {}, () => {});
  });
  afterAll(async () => {
    for (const table of [jobs, deployments, cloudConnections])
      await db.db.delete(table).where(eq(table.orgId, org.id));
    await db.db.delete(organizations).where(eq(organizations.id, org.id));
    await db.close();
  });
  const run = (options = {}, id = conn.id) =>
    service.submit(
      org.id,
      submitRequest.parse({ deploymentId: 'dep_' + dep.id, connectionId: id, input: {}, options }),
    );
  test('rejects quota, ownership and cost failures before dispatch', async () => {
    await expect(run({ spotOnly: true })).rejects.toThrow(/quota.*0 vCPUs/);
    await expect(run({}, randomUUID())).rejects.toThrow(/verified provider/);
    await expect(run({ maxCostUsd: 0.001 })).rejects.toThrow(/budget/);
    await expect(run({ maxDailyCostUsd: 0.000001 })).rejects.toThrow(/Daily GPU budget/);
  });
  test('checks image trust before quoting and prepares one protected CUDA deployment', async () => {
    const options = submitRequest.parse({deploymentId:'dep_' + dep.id,input:{},options:{allowSpot:false}}).options;
    await expect(estimateConnected(db.db,org.id,conn.id,{...dep,containerImage:'registry.example/model:latest'},{},options)).rejects.toThrow(/immutable image/);
    await expect(estimateConnected(db.db,randomUUID(),conn.id,dep,{},options)).rejects.toThrow(/not found/);
    const ids = await Promise.all([1,2].map(() => prepareFirstDeployment(db.db,org.id,image)));
    expect(ids[0]).toBe(ids[1]);
    const service = deploymentService(db.db);
    await expect(service.update(org.id,ids[0],{containerImage:'other'})).rejects.toThrow(/read-only/);
    const quote = await estimateConnected(db.db,org.id,conn.id,dep,{},options);
    expect(quote.estimates[0]).toMatchObject({gpuType:'a10g',isSpot:false});
    const pair = await prepareFirstDeployment(db.db,org.id,image,'a10g',2);
    expect(pair).not.toBe(ids[0]);
    expect(await prepareFirstDeployment(db.db,org.id,image,'l4',2)).not.toBe(pair);
    await service.update(org.id,pair,{status:'deleted'});
    expect(await prepareFirstDeployment(db.db,org.id,image,'a10g',2)).not.toBe(pair);
    expect(await db.db.select().from(jobs).where(eq(jobs.orgId,org.id))).toHaveLength(0);
  });
  test('only the owning workspace can prepare or inspect its connected example', async () => {
    const [other] = await db.db.insert(organizations).values({name:'Isolated tester'}).returning();
    const headers = async (orgId) => {
      const value = 'sk_test_' + randomUUID();
      await db.db.insert(apiKeys).values({orgId,keyPrefix:value.slice(0,10),keyHash:createHash('sha256').update(value).digest('hex'),scopes:['*']});
      return {authorization:'Bearer ' + value};
    };
    process.env.SCOPE_TRUSTED_PRINCIPAL = 'arn:aws:iam::111111111111:role/test';
    process.env.SCOPE_API_BACKGROUND_TASKS = 'false';
    const app = buildServer(async () => {}, { db: db.db, queue: {} });
    try {
      const mine=await headers(org.id), theirs=await headers(other.id);
      const path='/v1/cloud-connections/'+conn.id;
      const create=await app.inject({url:'/v1/cloud-connections',method:'POST',headers:mine,payload:{
        provider:'aws',name:'AWS setup',region:conn.region,configuration:{roleArn:conn.roleArn},
      }});
      expect(create.statusCode).toBe(201);
      const testPath='/v1/cloud-connections/'+create.json().id+'/test';
      expect((await app.inject({url:testPath,method:'POST',headers:theirs,payload:{}})).statusCode).toBe(404);
      expect((await app.inject({url:testPath,method:'POST',headers:mine,payload:{}})).json().status).toBe('verified');
      const check=path+'/image-approval?image='+encodeURIComponent(image);
      expect((await app.inject({url:check,headers:theirs})).statusCode).toBe(404);
      expect((await app.inject({url:check,headers:mine})).json()).toEqual({approved:true});
      const prepare = headers => app.inject({url:path+'/first-job',method:'POST',headers,payload:{}});
      expect((await prepare(theirs)).statusCode).toBe(404);
      const example = await prepare(mine);
      expect(example.statusCode).toBe(200);
      expect(example.json()).toMatchObject({image,pools:[{gpu:'a10g',vram:24,instance:'g5.xlarge'}]});
      expect((await prepare(mine)).json().deploymentId).toBe(example.json().deploymentId);
    } finally {
      await app.close();
      for(const orgId of [org.id,other.id]) await db.db.delete(apiKeys).where(eq(apiKeys.orgId,orgId));
      await db.db.delete(organizations).where(eq(organizations.id,other.id));
    }
  });
  test('prices connected Spot at the EC2 rate, enforces limits and settles a retried job once', async () => {
    spot.quota = true;
    try {
      const options = { spotOnly: true, maxPricePerHour: 0.3 };
      const body = submitRequest.parse({ deploymentId: 'dep_' + dep.id, connectionId: conn.id, input: { b: 2, a: 1 }, options });
      const key = randomUUID();
      const [a, b] = await Promise.all([service.submit(org.id, body, key),
        service.submit(org.id, { ...body, input: { a: 1, b: 2 } }, key)]);
      expect(a.id).toBe(b.id);
      await expect(service.submit(org.id, { ...body, input: {} }, key)).rejects.toThrow(/different job parameters/);
      const rows = await db.db.select().from(jobs).where(eq(jobs.orgId, org.id));
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.placement).toMatchObject({ spot: true, priceBasis: 'regional-spot-quote', pricePerHour: 0.25, demandMicros: 1000000 });
      const runs = await db.db.select().from(batchRuns).where(eq(batchRuns.jobId, row.id));
      expect(runs).toHaveLength(1);
      expect(runs[0].hourlyMicros).toBe(250000);
      const quote = await estimateConnected(db.db, org.id, conn.id, dep, body.input, body.options);
      expect(quote.estimates[0].isSpot).toBe(true);
      expect(Number(quote.reservedCostUsd)).toBe(Number(row.reservedUsd));
      await expect(run({ spotOnly: true, maxPricePerHour: 0.2 })).rejects.toThrow(/price limit/);
      spot.price = 0;
      await expect(run({ spotOnly: true })).rejects.toThrow(/No current AWS Spot quote/);
      const fallback = await run({ mode: 'spot', onDemandFallback: true });
      expect(fallback.execution.spot).toBe(false);
      expect(fallback.id).not.toBe(a.id);
      await db.db.update(jobs).set({ status: 'running' }).where(eq(jobs.id, row.id));
      const result = { status: 'completed', gpuMs: 3600000n, hourlyMicros: runs[0].hourlyMicros };
      await finishJob(db.db, org.id, row.id, result);
      await finishJob(db.db, org.id, row.id, result);
      const settled = await service.submit(org.id, body, key);
      expect(settled.cost).toMatchObject({ saved: '75.0%', spotPricePerHour: 0.25, onDemandPricePerHour: 1 });
      expect(await db.db.select().from(usageRecords).where(eq(usageRecords.jobId, row.id))).toHaveLength(1);
      const [other] = await db.db.insert(organizations).values({ name: 'Separate workspace' }).returning();
      try {
        const [d] = await db.db.insert(deployments).values({ name: 'Separate', slug: 'separate', containerImage: image, orgId: other.id }).returning();
        const otherJob = await service.submit(other.id, submitRequest.parse({ deploymentId: 'dep_' + d.id, input: {} }), key);
        expect(otherJob.id).not.toBe(a.id);
        await db.db.delete(queueOutbox).where(eq(queueOutbox.jobId, otherJob.id.slice(4)));
      } finally {
        for (const table of [jobs, deployments]) await db.db.delete(table).where(eq(table.orgId, other.id));
        await db.db.delete(organizations).where(eq(organizations.id, other.id));
      }
    } finally {
      spot.quota = false;
      spot.price = 0.25;
      for (const table of [usageRecords, jobs]) await db.db.delete(table).where(eq(table.orgId, org.id));
    }
  });
  test('restores the approved model on the same billing account and settles each segment once', async () => {
    spot.quota = true;
    const status = vi.spyOn(AwsProvider.prototype, 'status');
    vi.spyOn(AwsProvider.prototype, 'spotRate').mockResolvedValue(220000);
    vi.spyOn(AwsProvider.prototype, 'artifact').mockResolvedValue({count: 1, size: 512, gpu: 'a10g', checksum: 'f'.repeat(64)});
    const report = e => { throw e; };
    let id;
    try {
      const submitted = await run({ mode: 'spot', maxInterruptions: 1 });
      id = submitted.id.slice(4);
      const current = async () => (await db.db.select().from(batchRuns).where(eq(batchRuns.jobId,id)))[0];
      const first = await current();
      expect(first.request.RetryStrategy.Attempts).toBe(1);
      await db.db.update(deployments).set({containerImage: 'different:latest'}).where(eq(deployments.id,dep.id));
      const poll = async (detail) => {
        status.mockResolvedValue(detail);
        await db.db.update(batchRuns).set({batchId:randomUUID(),nextPollAt:new Date(0)}).where(eq(batchRuns.jobId,id));
        await Promise.all([advanceBatchJob(db.db,undefined,id),advanceBatchJob(db.db,undefined,id)]);
      };
      await poll({status:'FAILED',statusReason:'AWS Spot interruption',startedAt:1000,stoppedAt:11000});
      expect((await service.get(org.id,submitted.id)).status).toBe('interrupted');
      await Promise.all([schedule(db.db,undefined,report), schedule(db.db,undefined,report)]);
      const second = await current();
      expect(second.callbackToken).not.toBe(first.callbackToken);
      expect(second.request).toMatchObject({JobName:'scope-'+id+'-2',JobQueue:'demand-queue',RetryStrategy:{Attempts:1}});
      const env = Object.fromEntries(second.request.ContainerOverrides.Environment.map(e=>[e.Name,e.Value]));
      expect(JSON.parse(env.SCOPE_DEPLOYMENT).containerImage).toBe(image);
      const checkpoint = JSON.parse(env.SCOPE_CHECKPOINT);
      expect(checkpoint.spot).toBe(false);
      expect(checkpoint.resumeKey).toMatch('checkpoints/'+org.id+'/'+id+'/');
      expect(checkpointObjects.mock.calls.at(-1)[2].constructor.name).toBe('S3Client');
      await poll({status:'SUCCEEDED',startedAt:12000,stoppedAt:17000});
      const settled = await service.get(org.id,submitted.id);
      expect(settled).toMatchObject({status:'completed',connectionId:conn.id,cost:{interruptions:1,gpuSeconds:15,resumedFrom:checkpoint.resumeKey}});
      const attempts = await db.db.select().from(spotAttempts).where(eq(spotAttempts.jobId,id)).orderBy(spotAttempts.ordinal);
      expect(attempts.map(a=>[a.outcome,a.hourlyMicros,a.gpuMs])).toEqual([['interrupted',220000,10000n],['completed',1000000,5000n]]);
      const usage = await db.db.select().from(usageRecords).where(eq(usageRecords.jobId,id));
      expect(usage).toHaveLength(2);
      expect(usage.reduce((sum,u)=>sum+Number(u.costUsd),0).toFixed(6)).toBe(settled.cost.totalCostUsd);
      await schedule(db.db,undefined,report);
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      spot.quota = false;
      await db.db.update(deployments).set({containerImage:image}).where(eq(deployments.id,dep.id));
      if(id) {
        for(const table of [outputs, usageRecords]) await db.db.delete(table).where(eq(table.jobId,id));
        await db.db.delete(jobs).where(eq(jobs.id,id));
      }
    }
  });
  test('older AWS stacks run on demand and explain how to enable Spot-only jobs', async () => {
    spot.quota = true;
    spot.recovery = false;
    try {
      await expect(run({spotOnly:true})).rejects.toThrow(/Update the AWS runner/);
      const fallback = await run();
      expect(fallback.execution.spot).toBe(false);
    } finally {
      spot.quota = false; spot.recovery = true;
      await db.db.delete(jobs).where(eq(jobs.orgId,org.id));
    }
  });
  test.each([
    ['spot-only', {spotOnly:true,maxInterruptions:1}, 'interrupted', 'failed'],
    ['no fallback', {onDemandFallback:false,maxInterruptions:1}, 'interrupted', 'failed'],
    ['hourly cap', {maxPricePerHour:0.3,maxInterruptions:1}, 'interrupted', 'failed'],
    ['capacity wait', {spotOnly:true}, 'no-capacity', 'cancelled'],
    ['disconnected account', {}, 'disconnect', 'failed'],
    ['model error', {}, 'model error', 'failed'],
  ])('%s respects the selected interruption and spending policy', async (_name,options,outcome,expected) => {
    spot.quota = true;
    const detail = outcome === 'no-capacity' ? 'SCOPE spot capacity timeout' : outcome === 'model error' ? 'model error' : 'AWS Spot interruption';
    vi.spyOn(AwsProvider.prototype,'status').mockResolvedValue({status:'FAILED',statusReason:detail});
    try {
      const submitted = await run(options), id = submitted.id.slice(4);
      await db.db.update(batchRuns).set({batchId:randomUUID(),nextPollAt:new Date(0)}).where(eq(batchRuns.jobId,id));
      await advanceBatchJob(db.db,undefined,id);
      if(outcome === 'disconnect')
        await db.db.update(cloudConnections).set({removedAt:new Date()}).where(eq(cloudConnections.id,conn.id));
      await schedule(db.db,undefined,e=>{throw e;});
      if(outcome === 'disconnect')
        expect((await service.get(org.id,submitted.id)).error).toMatch(/disconnected/);
      if(outcome === 'no-capacity') {
        expect((await service.get(org.id,submitted.id)).statusReason).toMatch(/Waiting for Spot/);
        await service.cancel(org.id,submitted.id);
      }
      expect((await service.get(org.id,submitted.id)).status).toBe(expected);
      expect(await db.db.select().from(spotAttempts).where(eq(spotAttempts.jobId,id))).toHaveLength(1);
    } finally {
      vi.restoreAllMocks(); spot.quota = false;
      if(outcome === 'disconnect')
        await db.db.update(cloudConnections).set({removedAt:null}).where(eq(cloudConnections.id,conn.id));
      await db.db.delete(usageRecords).where(eq(usageRecords.orgId,org.id));
      await db.db.delete(jobs).where(eq(jobs.orgId,org.id));
    }
  });
  test('parallel submissions share the workspace cap and use its on-demand role', async () => {
    process.env.SCOPE_WORKSPACE_ACTIVE_JOBS = '1';
    const results = await Promise.allSettled([run(), run()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason.message).toMatch(/active job limit/);
    const [row] = await db.db.select().from(jobs).where(eq(jobs.orgId, org.id));
    expect(row.connectionId).toBe(conn.id);
    const publicJob = await service.get(org.id, 'job_' + row.id);
    const provider = await jobProvider(db.db, publicJob);
    expect(provider.config.region).toBe(conn.region);
    provider.close();
    expect(row.placement.spot).toBe(false);
    expect(Number(row.reservedUsd)).toBeGreaterThan(0);
  });
});
