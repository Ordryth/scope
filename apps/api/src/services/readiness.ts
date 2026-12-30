import type { createDatabase } from '@scope/db';
import type { createJobQueue } from '@scope/queue';

/** Check the database and queue connections used by the readiness probe. */
export function checkReadiness(db: ReturnType<typeof createDatabase>, queue: ReturnType<typeof createJobQueue>) {
  return async () => {
    if (!queue.getBackend().redisVersion) throw new Error('Waiting for initial Redis connection');
    await Promise.all([db.ping(), queue.getWaitingCount()]);
  };
}
