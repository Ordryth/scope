import { randomBytes, createHash } from 'node:crypto';
import process from 'node:process';
import Fastify from 'fastify';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  createDatabase,
  deployments,
  organizations,
  jobs,
  gpuOffers,
  cloudRuns,
  outputs,
  usageRecords,
  apiKeys,
} from '@scope/db';
import { registerRoutes } from '../dist/routes/index.js';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { advanceCloud, pollCloud } from '../dist/market/lifecycle.js';
import { launch, observe, release } from '../dist/market/executors.js';
import { schedule } from '../dist/market/scheduler.js';
import { pruneCheckpoints } from '../dist/market/checkpoints.js';
import { removeCheckpoint } from '../dist/market/artifacts.js';

vi.mock('../dist/market/executors.js', async (original) => ({
  ...(await original()),
  launch: vi.fn(),
  observe: vi.fn(),
  release: vi.fn(),
}));
vi.mock('../dist/market/artifacts.js', async (original) => ({
  ...(await original()),
  checkpointObjects: async (_s, prefix) =>
    [1, 2, 3, 4].map((n) => prefix + 'checkpoint-170000000000' + n + '.tar.gz'),
  checkpointReadUrl: async () => 'https://bucket.example/resume.tar.gz',
  removeCheckpoint: vi.fn(),
  artifactSize: async () => 2048,
  artifactUrl: async () => 'https://bucket.example/job-object',
}));

describe.skipIf(!process.env.DATABASE_URL)('marketplace HTTP to cloud settlement', () => {
  let database, db, org, dep, api;
  const token = 'sk_test_' + randomBytes(24).toString('hex');
  const pool = {
    id: 'fixture-pool',
    provider: 'coreweave',
    region: 'fixture-region',
    instanceType: 'fixture-h100',
    gpu: 'h100',
    cards: 1,
    registries: ['docker.io'],
    spot: false,
    coldStartSeconds: 0,
    bucket: 'scope-test',
    s3Region: 'us-east-1',
  };
  const market = { pools: [pool, { ...pool, id: 'fixture-spot', spot: true }] };
  const offerId = 'fixture-' + token.slice(-12);
  const post = (url, payload) =>
    api.inject({ method: 'POST', url: '/v1' + url, headers: { authorization: 'Bearer ' + token }, payload });
  const due = (id) =>
    db
      .update(cloudRuns)
      .set({ nextPollAt: new Date(0) })
      .where(eq(cloudRuns.jobId, id));
  beforeAll(async () => {
    database = createDatabase(process.env.DATABASE_URL);
    db = database.db;
    [org] = await db.insert(organizations).values({ name: 'Marketplace integration' }).returning();
    [dep] = await db
      .insert(deployments)
      .values({ orgId: org.id, name: 'Model', slug: 'model', gpuType: 'h100', containerImage: 'team/model' })
      .returning();
    await db
      .insert(apiKeys)
      .values({ orgId: org.id, keyPrefix: token.slice(0, 10), keyHash: createHash('sha256').update(token).digest('hex'), scopes: ['*'] });
    await db.insert(gpuOffers).values({
      id: offerId,
      provider: pool.provider,
      region: pool.region,
      instanceType: pool.instanceType,
      gpu: pool.gpu,
      cards: 1,
      vram: 80,
      availability: 'available',
      source: 'fixture',
      hourly: 3600000,
      updatedAt: new Date(),
    });
    api = Fastify();
    registerErrors(api);
    api.register(async (a) => registerRoutes(a, { db, queue: {}, market }), {
      prefix: '/v1',
    });
  });
  afterAll(async () => {
    await api?.close();
    if (org) {
      const saved = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.orgId, org.id));
      for (const j of saved) await db.delete(outputs).where(eq(outputs.jobId, j.id));
      for (const table of [usageRecords, jobs, deployments, apiKeys])
        await db.delete(table).where(eq(table.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
      await db.delete(gpuOffers).where(eq(gpuOffers.id, offerId));
    }
    await database?.close();
  });
  test('filters, recommends, dispatches once, locks rates and settles actual runtime', async () => {
    const body = {
      deploymentId: 'dep_' + dep.id,
      input: { text: 'test' },
      options: {
        mode: 'cheapest',
        allowedProviders: ['coreweave'],
        allowedRegions: [pool.region],
        maxPricePerHour: 4,
      },
    };
    const view = (await api.inject('/v1/gpus/h100?provider=coreweave&vram=80')).json();
    expect(view.providers).toContainEqual(
      expect.objectContaining({ instanceType: pool.instanceType, price: 3.6, configured: true }),
    );
    const q = (await post('/jobs/estimate', body)).json();
    expect(q.recommendation.provider).toBe('coreweave');
    expect(
      (await post('/jobs', { ...body, options: { ...body.options, maxPricePerHour: 1 } })).statusCode,
    ).toBe(409);
    const created = await post('/jobs', body);
    expect(created.statusCode).toBe(202);
    const id = created.json().id.slice(4);
    expect(created.json().execution.instanceType).toBe(pool.instanceType);
    observe.mockResolvedValueOnce({ state: 'missing' });
    launch.mockResolvedValue('remote-id');
    await Promise.all([advanceCloud(db, id), advanceCloud(db, id)]);
    expect(launch).toHaveBeenCalledTimes(1);
    await db.update(gpuOffers).set({ hourly: 9900000 }).where(eq(gpuOffers.id, offerId));
    await due(id);
    observe.mockResolvedValue({ id: 'remote-id', state: 'completed', start: 1000, end: 6000 });
    await advanceCloud(db, id);
    const result = (
      await api.inject({ url: '/v1/jobs/job_' + id, headers: { authorization: 'Bearer ' + token } })
    ).json();
    expect(result).toMatchObject({
      status: 'completed',
      providerUsed: 'coreweave',
      cost: { gpuSeconds: 5, pricePerHour: 3.6, totalCostUsd: '0.005000', scopeFeeUsd: '0.000000' },
    });
    expect(
      (
        await api.inject({
          url: '/v1/jobs/job_' + id + '/output',
          headers: { authorization: 'Bearer ' + token },
        })
      ).headers.location,
    ).toBe('https://bucket.example/job-object');
    await pollCloud(db, (e) => {
      throw e;
    });
    await advanceCloud(db, id);
    expect(release).toHaveBeenCalled();
    expect(await db.select().from(usageRecords).where(eq(usageRecords.jobId, id))).toHaveLength(1);
  });
  test('reclaims a spot attempt, restores the latest checkpoint on demand, and meters both rates once', async () => {
    await db.update(gpuOffers).set({ hourly: 3600000, spotHourly: 900000 }).where(eq(gpuOffers.id, offerId));
    const created = await post('/jobs', {
      deploymentId: 'dep_' + dep.id,
      input: {},
      options: { mode: 'spot', maxInterruptions: 1 },
    });
    expect(created.json().execution.spot).toBe(true);
    const id = created.json().id.slice(4);
    const stored = async () => (await db.select().from(cloudRuns).where(eq(cloudRuns.jobId, id)))[0];
    const first = await stored();
    observe.mockResolvedValueOnce({ state: 'missing' });
    launch.mockResolvedValueOnce('old-id');
    await advanceCloud(db, id);
    observe.mockResolvedValueOnce({
      state: 'failed',
      id: 'old-id',
      start: 1000,
      end: 5000,
      interrupted: true,
    });
    await due(id);
    await advanceCloud(db, id);
    expect((await db.select().from(jobs).where(eq(jobs.id, id)))[0].status).toBe('interrupted');
    await pruneCheckpoints(db);
    expect(removeCheckpoint).toHaveBeenCalledTimes(1);
    await Promise.all([
      schedule(db, market, (e) => {
        throw e;
      }),
      schedule(db, market, (e) => {
        throw e;
      }),
    ]);
    const replacement = await stored();
    expect(replacement.spec.model.id).toBe(id);
    expect(replacement.spec.model.executionId).not.toBe(first.spec.model.executionId);
    expect(replacement.spec.model.checkpoint).toMatchObject({
      spot: false,
      resume: 'https://bucket.example/resume.tar.gz',
    });
    observe.mockResolvedValueOnce({ state: 'missing' });
    launch.mockResolvedValueOnce('new-id');
    await advanceCloud(db, id);
    await due(id);
    observe.mockResolvedValueOnce({ id: 'new-id', state: 'completed', start: 7000, end: 9000 });
    await advanceCloud(db, id);
    const j = (await db.select().from(jobs).where(eq(jobs.id, id)))[0];
    expect(j.costBreakdown).toMatchObject({
      gpuSeconds: 6,
      totalCostUsd: '0.003000',
      interruptions: 1,
      saved: '50.0%',
      onDemandWouldBe: 0.006,
    });
    expect(j.costBreakdown.resumedFrom).toContain('checkpoint-1700000000004');
    expect(await db.select().from(usageRecords).where(eq(usageRecords.jobId, id))).toHaveLength(2);
  });
  test('spot-only waits for inventory and can be cancelled before dispatch', async () => {
    const res = await post('/jobs', {
      deploymentId: 'dep_' + dep.id,
      input: {},
      options: { spotOnly: true, allowedRegions: ['absent'] },
    });
    expect(res.json()).toMatchObject({ status: 'pending', execution: null });
    expect((await post('/jobs/' + res.json().id + '/cancel', {})).json().status).toBe('cancelled');
  });
});
