/** Persisted job lifecycle values. */
export const jobStates = ['pending', 'queued', 'running', 'interrupted', 'completed', 'failed', 'cancelled'] as const;

/** Status of a workload at a point in its lifecycle. */
export type JobState = (typeof jobStates)[number];

const transitions: Record<JobState, readonly JobState[]> = {
  pending: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['queued', 'interrupted', 'completed', 'failed', 'cancelled'],
  interrupted: ['queued','failed','cancelled'],
  completed: [], failed: [], cancelled: [],
};

/** Whether a job may move directly between two states. */
export function canTransition(from: JobState, to: JobState): boolean {
  return transitions[from].includes(to);
}

/** Terminal jobs cannot be transitioned again. */
export function isTerminalStatus(status: JobState): boolean {
  return transitions[status].length === 0;
}

/** Validate the transition and stamp the corresponding lifecycle event. */
export function getTransitionUpdates(from: JobState, to: JobState, now = new Date()) {
  if (!canTransition(from, to)) throw new Error(`Invalid job transition from ${from} to ${to}`);
  if (to === 'interrupted') return { status: to };
  if (to === 'queued') return { status: to, queuedAt: now };
  if (to === 'running') return { status: to, startedAt: now };
  return { status: to, completedAt: now };
}
