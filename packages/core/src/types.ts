import type { JobState } from './job-state.js';

/** Identity and status shared by job summaries. */
export interface JobSummary {
  id: string;
  status: JobState;
}
