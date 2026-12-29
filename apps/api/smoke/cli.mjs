/** Live, billable dev verification of the packaged CLI and deployed AWS worker. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { createDatabase, organizations, apiKeys, batchRuns } from '@scope/db';
import { createJobQueue } from '@scope/queue';
import { buildServer } from '../dist/server.js';
import { configuredProvider } from '../dist/services/aws-provider.js';

const aws = configuredProvider();
if (!aws?.config.repository) throw new Error('Export the current dev aws_executor config first.');
const db = createDatabase(process.env.DATABASE_URL);
const queue = createJobQueue(process.env.REDIS_URL);
const app = buildServer(() => db.ping(), { db: db.db, queue, aws });
const project = await mkdtemp(join(tmpdir(), 'scope-cli-gpu-'));
const key = 'sk_test_' + randomBytes(24).toString('hex');
const hash = createHash('sha256').update(key).digest('hex');
const cli = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
let jobId;
try {
  const [org] = await db.db.insert(organizations).values({ name: 'CLI verification' }).returning();
  await db.db
    .insert(apiKeys)
    .values({
      orgId: org.id,
      name: 'CLI verification',
      keyPrefix: 'sk_test_',
      keyHash: hash,
      scopes: ['*'],
      expiresAt: new Date(Date.now() + 3600000),
    });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  async function run(...args) {
    const result = await promisify(execFile)(process.execPath, [cli, ...args], {
      cwd: project,
      timeout: 900000,
      env: { ...process.env, SCOPE_API_URL: origin, SCOPE_API_KEY: key },
    });
    return result.stdout.trim();
  }
  const name = basename(project).toLowerCase();
  await cp(fileURLToPath(new URL('../../worker/smoke/gpu/', import.meta.url)), project, { recursive: true });
  await run('init');
  await run('validate');
  console.log(await run('whoami'));
  console.log(await run('deploy', '--gpu', 'a10g'));
  console.log(await run('estimate', name));
  jobId = await run('run', name, '--input', JSON.stringify({ message: 'CLI CUDA verification' }));
  console.log('Submitted', jobId);
  const logs = await run('logs', jobId, '--follow');
  const job = JSON.parse(await run('jobs', 'get', jobId));
  assert.equal(job.status, 'completed', job.error);
  assert.match(logs, /CUDA verification: NVIDIA A10G returned 42/);
  assert.equal(job.providerUsed, 'aws');
  assert.ok(job.output.sha256 && job.output.s3Key);
  assert.equal(JSON.parse(await run('usage')).summary.totalJobs, 1);
  console.log(JSON.stringify({ id: job.id, gpu: job.gpuTypeUsed, logs, cost: job.cost }));
  jobId = undefined;
  await run('deployments', 'delete', name);
} finally {
  try {
    if (jobId) {
      const [run] = await db.db
        .select({ id: batchRuns.batchId })
        .from(batchRuns)
        .where(eq(batchRuns.jobId, jobId.slice(4)));
      if (run?.id) {
        const remote = await aws.status(run.id);
        if (!['FAILED', 'SUCCEEDED'].includes(remote.status)) await aws.cancel(run.id);
      }
    }
  } finally {
    await app.close();
    await db.db.delete(apiKeys).where(eq(apiKeys.keyHash, hash));
    await Promise.all([db.close(), queue.close(), rm(project, { recursive: true, force: true })]);
    aws.close();
  }
}
