import process from 'node:process';
import console from 'node:console';
import { URL } from 'node:url';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { createDatabase, apiKeys, organizations, usageRecords, batchRuns } from '@scope/db';
import { createJobQueue } from '@scope/queue';
import { buildServer } from '../dist/server.js';
import { advanceBatchJob } from '../dist/services/batch-lifecycle.js';
import { configuredProvider } from '../dist/services/aws-provider.js';

const aws = configuredProvider();
if (!aws || !process.env.SCOPE_SMOKE_IMAGE) throw new Error('Set SCOPE_AWS_CONFIG_FILE and SCOPE_SMOKE_IMAGE');
const gpuCount = Number(process.env.SCOPE_SMOKE_GPU_COUNT ?? 1);
assert(Number.isInteger(gpuCount) && gpuCount >= 1 && gpuCount <= 256);
const database = createDatabase(process.env.DATABASE_URL);
const db = database.db;
const queue = createJobQueue(process.env.REDIS_URL);
// Poll only this test's job when sharing an operator Batch configuration.
process.env.SCOPE_API_BACKGROUND_TASKS = 'false';
const app = buildServer(async () => { await database.ping(); }, { db, queue, aws });
const token = 'sk_test_' + randomBytes(24).toString('hex');
const hash = createHash('sha256').update(token).digest('hex');
const temp = await mkdtemp(join(tmpdir(), 'scope-gpu-'));
async function request(method, path, payload, headers = {}) {
  const response = await app.inject({ method, url: '/v1/' + path, payload, headers: { authorization: 'Bearer ' + token, ...headers } });
  if (response.statusCode >= 400) throw new Error(response.body);
  return response;
}
let job;
try {
  const [org] = await db.insert(organizations).values({ id: process.env.SCOPE_SMOKE_ORG_ID, name: 'GPU verification' }).returning();
  await db.insert(apiKeys).values({ orgId: org.id, keyHash: hash, keyPrefix: 'sk_test_', scopes: ['*'],
    expiresAt: new Date(Date.now() + 3600000) });
  const dep = (await request('POST','deployments',{ name: 'CUDA verification', containerImage: process.env.SCOPE_SMOKE_IMAGE,
    timeoutSeconds: 300, gpuType: process.env.SCOPE_SMOKE_GPU_TYPE ?? 'a10g', gpuCount })).json();
  const input = { message: 'SCOPE GPU smoke test', workspace: org.id };
  const requestId = randomBytes(16).toString('hex');
  const submit = () => request('POST', 'jobs', { deploymentId: dep.id, input }, { 'idempotency-key': requestId });
  job = (await submit()).json();
  assert.equal((await submit()).json().id, job.id);
  console.log('Submitted', job.id);
  const deadline = Date.now() + 15 * 60000;
  let previous;
  while (Date.now() < deadline) {
    await advanceBatchJob(db, aws, job.id.slice(4));
    job = (await request('GET','jobs/' + job.id)).json();
    if (previous !== job.status) console.log('SCOPE status', job.status);
    previous = job.status;
    if (['completed','cancelled','failed'].includes(job.status)) break;
    await sleep(8000);
  }
  assert.equal(job.status, 'completed', job.error ?? 'GPU job did not complete');
  const download = await request('GET', 'jobs/' + job.id + '/output');
  assert.equal(download.statusCode, 302);
  const signed = new URL(download.headers.location);
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '86400');
  const result = await globalThis.fetch(signed);
  assert.equal(result.status, 200);
  const tar = join(temp, 'output.tar');
  const bytes = Buffer.from(await result.arrayBuffer());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), job.output.sha256);
  await writeFile(tar, bytes);
  const member = execFileSync('tar',['-tf',tar],{encoding:'utf8'}).trim().split(/\r?\n/).find(k=>k.endsWith('result.json'));
  const model = JSON.parse(execFileSync('tar',['-xOf',tar,member],{encoding:'utf8'}));
  assert.equal(model.gpuValue, 42);
  assert.deepEqual(model.input, input);
  if (gpuCount > 1 || model.devices) {
    assert.equal(model.devices.length, gpuCount);
    assert(model.devices.every(device => device.gpuValue === 42));
  }
  const id = job.id.slice(4);
  const records = await db.select().from(usageRecords).where(eq(usageRecords.jobId,id));
  assert.equal(records.length, 1);
  assert.equal(records[0].provider, 'aws');
  assert.equal(records[0].orgId, org.id);
  assert.equal(records[0].costUsd, job.cost.totalCostUsd);
  const [run] = await db.select({ id: batchRuns.batchId }).from(batchRuns).where(eq(batchRuns.jobId,id));
  console.log(JSON.stringify({ job: job.id, batch: run.id, model, cost: job.cost, output: job.output }));
} finally {
  try {
    if (job && !['completed','failed','cancelled'].includes(job.status)) {
      await request('POST','jobs/' + job.id + '/cancel');
      const [run] = await db.select({ id: batchRuns.batchId }).from(batchRuns).where(eq(batchRuns.jobId,job.id.slice(4)));
      if (run?.id) await aws.cancel(run.id);
    }
  } finally {
    await app.close();
    await db.delete(apiKeys).where(eq(apiKeys.keyHash,hash));
    await Promise.all([queue.close(), database.close(), rm(temp,{recursive:true,force:true})]);
    aws.close();
  }
}
