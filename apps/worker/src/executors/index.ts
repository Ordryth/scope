import type { Processor } from 'bullmq';
import type { JobPayload } from '@scope/shared';

/** Processor contract for a future execution backend. */
export type JobExecutor = Processor<JobPayload>;
