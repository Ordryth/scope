import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import { batchRuns, createDatabase, deployments, jobs, organizations, usageRecords } from '@scope/db';
import { advanceBatchJob } from '../dist/services/batch-lifecycle.js';

describe.skipIf(!process.env.DATABASE_URL)('durable Batch settlement', () => {
  let database, db, org, dep;
  beforeAll(async () => {
    database = createDatabase(process.env.DATABASE_URL);
    db = database.db;
    [org] = await db.insert(organizations).values({ name:'Batch lifecycle test' }).returning();
    [dep] = await db.insert(deployments).values({ orgId:org.id, name:'test', slug:'model', containerImage:'model' }).returning();
  });
  afterAll(async () => {
    if (org) {
      for (const table of [usageRecords, jobs, deployments]) await db.delete(table).where(eq(table.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
    }
    await database?.close();
  });
  async function fixture(cancelRequested = false) {
    const [job] = await db.insert(jobs).values({ orgId:org.id, deploymentId:dep.id, providerUsed:'aws',
      gpuTypeUsed:'a10g',executionGpuCount:1,status:'queued' }).returning();
    await db.insert(batchRuns).values({ jobId:job.id, callbackToken:randomUUID(), dispatchArn:'test',
      batchId:randomUUID(), request:{}, hourlyMicros:1006000, cancelRequested, nextPollAt:new Date(0) });
    return job;
  }
  test('duplicate pollers settle retries and diagnostics once',async () => {
    const job = await fixture();
    const provider = { status: async () => ({ status:'FAILED', stoppedAt:4000, statusReason:'Model exited',
      attempts:[{startedAt:1000,stoppedAt:2000},{startedAt:3000,stoppedAt:4000}], container:{logStreamName:'job/stream'} }),
      logs:async ()=>'model diagnostic' };
    await Promise.all([advanceBatchJob(db,provider,job.id), advanceBatchJob(db,provider,job.id)]);
    const [done] = await db.select().from(jobs).where(eq(jobs.id,job.id));
    expect(done.status).toBe('failed');
    expect(done.attempt).toBe(2);
    expect(done.gpuMs).toBe(2000n);
    expect(done.error).toContain('model diagnostic');
    const records = await db.select().from(usageRecords).where(eq(usageRecords.jobId,job.id));
    expect(records).toHaveLength(1);
    expect(records[0].provider).toBe('aws');
  });
  test('pending cancellation reaches Batch and bills zero before execution',async () => {
    const job = await fixture(true);
    let sent = false;
    const provider = { status:async () => sent ? {status:'FAILED',statusReason:'Cancelled by SCOPE user'} : {status:'RUNNABLE'},
      cancel:async () => { sent = true; } };
    await advanceBatchJob(db,provider,job.id);
    expect(sent).toBe(true);
    await db.update(batchRuns).set({nextPollAt:new Date(0)}).where(eq(batchRuns.jobId,job.id));
    await advanceBatchJob(db,provider,job.id);
    const [done] = await db.select().from(jobs).where(eq(jobs.id,job.id));
    expect(done.status).toBe('cancelled');
    expect(done.costUsd).toBe('0.000000');
  });
});
