import { z } from 'zod';

/** Reference to the durable job record carried by a queue message. */
export const jobSchema = z.object({ jobId: z.string().uuid() }).strict();

/** Validated queue payload. */
export type JobPayload = z.infer<typeof jobSchema>;
