/** Persisted job lifecycle values. */
export const jobStates = ['pending', 'queued', 'running', 'completed', 'failed', 'cancelled'] as const;

/** Status of a workload at a point in its lifecycle. */
export type JobState = (typeof jobStates)[number];
