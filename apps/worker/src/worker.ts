import { Worker } from 'bullmq';
import { redisConnection, jobQueueName, jobQueuePrefix } from '@scope/queue';
import type { JobPayload } from '@scope/shared';
import type { JobExecutor } from './executors/index.js';

/** Connect to BullMQ. Jobs are consumed only when an executor is supplied. */
export function createWorker(url: string, executor?: JobExecutor) {
  return new Worker<JobPayload>(jobQueueName, executor, {
    prefix: jobQueuePrefix,
    connection: { ...redisConnection(url), maxRetriesPerRequest: null },
  });
}
