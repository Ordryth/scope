import { z } from 'zod';

/** Resource identifiers on the wire retain their PostgreSQL UUID payload. */
export function resourceId(prefix: string) {
  return z.string().startsWith(prefix + '_').refine(s => z.string().uuid().safeParse(s.slice(prefix.length + 1)).success, 'Invalid resource ID');
}

export const gpuType = z.enum(['auto', 't4', 'l4', 'a10', 'a10g', 'a100-40gb', 'a100-80gb', 'h100', 'h200', 'p4', 'v100-16gb', 'v100-32gb', 'l40', 'l40s', 'b200', 'b300', 'gb200', 'gb300', 'rtx-pro-4500', 'rtx-pro-6000', 'gh200', 'h100-nvl', 'a6000', 'quadro-rtx-6000']);
export const cloudProvider = z.enum(['aws', 'gcp', 'azure', 'coreweave', 'lambda', 'runpod']);
export const status = z.enum(['pending', 'queued', 'running', 'interrupted', 'completed', 'failed', 'cancelled']);
export const mode = z.enum(['fastest', 'balanced', 'cheapest', 'spot', 'batch']);
export const httpUrl = z.string().url().regex(/^https?:\/\//i);
export const timestamp = z.string().datetime();
export const money = z.string().regex(/^\d+\.\d{6}$/);

export function pageFields(prefix: string) {
  return {
    after: resourceId(prefix).optional(), before: resourceId(prefix).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  };
}

export function singleCursor(q: { after?: string; before?: string }) { return !(q.after && q.before); }

export function pageResponse<T extends z.ZodTypeAny>(item: T) {
  return z.object({ data: z.array(item), pageInfo: z.object({
    startCursor: z.string().nullable(), endCursor: z.string().nullable(), hasMore: z.boolean(),
  }) });
}
