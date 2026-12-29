import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDatabase, organizations, deployments, jobs, cloudConnections } from '@scope/db';
import { submitRequest } from '@scope/shared';
import { jobService } from '../dist/services/job.service.js';
import { jobProvider } from '../dist/services/connections.js';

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
    pools: [true, false].map((spot) => ({
      gpu: 'a10g',
      instanceType: 'g5.xlarge',
      cards: 1,
      vram: 24,
      spot,
      queue: 'queue',
      definition: 'definition',
      dispatch: 'dispatch',
      hourlyMicros: 1000000,
    })),
  }),
  quotaCheck: async (_region, _instance, spot) => ({
    limit: spot ? 0 : 96,
    required: 4,
    available: !spot,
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
