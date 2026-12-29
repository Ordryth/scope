import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import Docker from 'dockerode';
import { Redis } from 'ioredis';
import { createDatabase } from '@scope/db';
import { createJobQueue, redisConnection } from '@scope/queue';
import { requiredEnv } from '@scope/shared';
import { localJobStorage } from '@scope/storage';
import { dockerProcessor, repairFailed } from './processor.js';
import { deliverWebhooks } from './webhooks.js';
import { createWorker } from './worker.js';

const redisUrl = requiredEnv('REDIS_URL');
const db = createDatabase(requiredEnv('DATABASE_URL'));
const base = new URL(process.env.SCOPE_API_BASE_URL ?? `http://localhost:${process.env.API_PORT ?? 3000}`);
if (!['https:', 'http:'].includes(base.protocol)) throw new Error('Invalid SCOPE_API_BASE_URL');
const docker = new Docker();
const queue = createJobQueue(redisUrl);
const redis = new Redis({ ...redisConnection(redisUrl), maxRetriesPerRequest: 1 });
const id = randomUUID();
const heartbeatKey = 'scope:workers:' + id + ':heartbeat';
const worker = createWorker(redisUrl, dockerProcessor(db.db, docker, localJobStorage(), base.href));
let activeJob: string | undefined;
let draining = false;
let failedOffset = 0;

async function heartbeat() {
  await redis.set(heartbeatKey, JSON.stringify({
    id, host: hostname(), pid: process.pid, activeJob, draining, lastHeartbeat: new Date().toISOString(),
  }), 'EX', 90);
  console.info('Worker heartbeat', id, activeJob ?? 'idle');
}

async function reconcileFailures() {
  const failed = await queue.getFailed(failedOffset, failedOffset + 24);
  for (const job of failed) await repairFailed(db.db, docker, job);
  failedOffset = failed.length < 25 ? 0 : failedOffset + 25;
}

function periodically(task: () => Promise<void>, ms: number, label: string) {
  let pending: Promise<void> | undefined;
  const run = () => {
    pending ??= task().catch(error => console.error(label, error.message)).finally(() => { pending = undefined; });
  };
  const timer = setInterval(run, ms);
  timer.unref();
  run();
  return async () => { clearInterval(timer); await pending; };
}

const notify = () => deliverWebhooks(db.db, process.env.WORKER_LOCAL_WEBHOOK_ORIGIN);
const stopHeartbeat = periodically(heartbeat, 30000, 'Heartbeat failed');
const stopRepair = periodically(reconcileFailures, 30000, 'Failure reconciliation failed');
const stopNotifications = periodically(notify, 1000, 'Webhook dispatcher failed');
worker.on('ready', () => console.info('Worker ready', id));
worker.on('active', job => { activeJob = job.id; console.info('Job active', job.id, job.attemptsMade + 1); });
worker.on('completed', job => { activeJob = undefined; console.info('Queue job completed', job.id); });
worker.on('failed', (job, error) => { activeJob = undefined; console.warn('Queue attempt failed', job?.id, error.message); });
worker.on('stalled', jobId => console.warn('Queue lock stalled', jobId));
worker.on('error', error => console.error('Worker error', error.message));
queue.on('error', error => console.error('Queue error', error.message));
redis.on('error', error => console.error('Heartbeat connection error', error.message));

async function stop() {
  if (draining) return;
  draining = true;
  console.info('Worker draining', id, activeJob ?? 'idle');
  try {
    await worker.close();
    await Promise.all([stopHeartbeat(), stopRepair(), stopNotifications()]);
    await notify();
  } catch (error) { console.error('Worker shutdown failed', error); process.exitCode = 1; }
  finally {
    try { await redis.del(heartbeatKey); } finally {
      redis.disconnect();
      if (process.connected) process.disconnect();
      await Promise.all([queue.close(), db.close()]);
    }
  }
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.on('message', message => { if (message === 'shutdown') void stop(); });
