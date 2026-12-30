import process from 'node:process';
import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { apiKeys, createDatabase, organizations, deployments, jobs, cloudConnections, batchRuns, usageRecords, finishJob, queueOutbox } from '@scope/db';
import { submitRequest } from '@scope/shared';
import { jobService } from '../dist/services/job.service.js';
import { jobProvider } from '../dist/services/connections.js';
import { estimateConnected } from '../dist/services/connected-submit.js';
import { deploymentService, prepareFirstDeployment } from '../dist/services/deployment.service.js';
import { buildServer } from '../dist/server.js';

const spot = vi.hoisted(() => ({ quota: false, price: 0.25 }));
vi.mock('../dist/services/aws-spot.js', async (original) => ({
  ...(await original()),
  connectedSpotPrices: async () => spot.price ? new Map([['g5.xlarge', spot.price]]) : new Map(),
}));
const image = 'registry.example/model@sha256:' + 'a'.repeat(64);
vi.mock('../dist/services/connections.js', async (original) => ({
  ...(await original()),
  executorConfig: async () => ({
    region: 'us-east-1',
    registry: 'registry.example',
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
    expect(await db.db.select().from(jobs).where(eq(jobs.orgId,org.id))).toHaveLength(0);
  });
  test('only the owning workspace can prepare or inspect its connected example', async () => {
    const [other] = await db.db.insert(organizations).values({name:'Isolated tester'}).returning();
    const headers = async (orgId) => {
      const value = 'sk_test_' + randomUUID();
      await db.db.insert(apiKeys).values({orgId,keyHash:createHash('sha256').update(value).digest('hex'),scopes:['jobs:read','deployments:write']});
      return {authorization:'Bearer ' + value};
    };
    process.env.SCOPE_TRUSTED_PRINCIPAL = 'arn:aws:iam::111111111111:role/test';
    process.env.SCOPE_API_BACKGROUND_TASKS = 'false';
    const app = buildServer(async () => {}, { db: db.db, queue: {} });
    try {
      const mine=await headers(org.id), theirs=await headers(other.id);
      const path='/v1/cloud-connections/'+conn.id;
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
