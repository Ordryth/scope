import { Queue } from 'bullmq';
import type { JobPayload } from '@scope/shared';

/** Queue shared by SCOPE producers and workers. */
export const jobQueueName = 'execute';
export const jobQueuePrefix = 'scope:jobs';

/** Parse a Redis URL, including authentication, database number and TLS. */
export function redisConnection(value: string) {
  const url = new URL(value);
  const database = url.pathname.slice(1);
  if (!['redis:', 'rediss:'].includes(url.protocol) || !/^\d*$/.test(database)
      || !Number.isSafeInteger(Number(database)) || url.search || url.hash) {
    throw new Error('Expected a Redis URL with an optional database number');
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 6379),
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    db: Number(database),
    ...(url.protocol === 'rediss:' && { tls: {} }),
  };
}

/** Open the job producer connection. The caller owns its lifecycle. */
export function createJobQueue(url: string): Queue<JobPayload> {
  return new Queue<JobPayload>(jobQueueName, {
    prefix: jobQueuePrefix,
    connection: { ...redisConnection(url), maxRetriesPerRequest: 1, commandTimeout: 3000, enableOfflineQueue: false },
    defaultJobOptions: {
      attempts: 4,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 86400 },
      removeOnFail: { age: 604800 },
    },
  });
}
