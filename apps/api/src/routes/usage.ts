import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {jobs, type Database} from '@scope/db';
import {and,eq,sql} from 'drizzle-orm';
import { ApiError, timestamp } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { usageSummary } from '../services/usage.service.js';

const query = z.object({ start: z.string().date().optional(), end: z.string().date().optional() }).strict();
const breakdown = z.object({
  period: z.object({ start: timestamp, end: timestamp }),
  byGpuType: z.array(z.object({ gpuType: z.string(), jobs: z.number(), gpuSeconds: z.number(), costUsd: z.string() })),
});
const response = breakdown.extend({ summary: z.object({
  totalJobs: z.number(), completedJobs: z.number(), failedJobs: z.number(), totalGpuSeconds: z.number(),
  totalGpuMinutes: z.number(), totalCloudCostUsd: z.string(), totalScopeFeeUsd: z.string(), totalCostUsd: z.string(),
}) });

export function registerUsage(app: FastifyInstance, db: Database) {
  app.get('/usage/spot',{onRequest:authorize(db,'usage:read')},async r=>{
    const [s]=await db.select({jobs:sql<number>`count(*)::int`,
      successRate:sql<number|null>`round(100.0*count(*) filter(where status='completed')/nullif(count(*),0),2)::float8`,
      averageInterruptions:sql<number|null>`avg((cost_breakdown->>'interruptions')::integer)::float8`,
      averageSavingsPercent:sql<number|null>`avg(100*(1-(cost_breakdown->>'actualCost')::numeric/nullif((cost_breakdown->>'onDemandWouldBe')::numeric,0)))::float8`
    }).from(jobs).where(and(eq(jobs.orgId,r.orgId),sql`status in ('completed','failed') and completed_at>now()-interval '30 days' and cost_breakdown ? 'interruptions'`));
    return {windowDays:30,...s};
  });
  for (const path of ['/usage', '/usage/breakdown']) {
    app.get(path, { onRequest: authorize(db, 'usage:read') }, async r => {
      const period = validate(query, r.query);
      const end = new Date(period.end ?? new Date().toISOString().slice(0,10));
      const start = period.start ? new Date(period.start) : new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
      if (start > end) throw new ApiError('BAD_REQUEST', 'start must precede or equal end');
      end.setUTCDate(end.getUTCDate() + 1);
      const data = await usageSummary(db, r.orgId, start, end);
      return (path === '/usage' ? response : breakdown).parse(data);
    });
  }
}
