import { and, countDistinct, eq, gte, lt, sql } from 'drizzle-orm';
import { jobs, usageRecords as usage, type Database } from '@scope/db';

export const usageNow = sql`now()`;

// Legacy records contain only a total. Split those using the original 25% markup.
export const recordedCloudCost = sql`coalesce(${usage.cloudCostUsd}, ${usage.costUsd} / 1.25)`;

/** Aggregate recorded GPU usage in a UTC half-open time window. */
export async function usageSummary(db: Database, orgId: string, start: Date, endExclusive: Date) {
  const where = and(eq(usage.orgId, orgId), gte(usage.recordedAt, start), lt(usage.recordedAt, endExclusive));
  const fee = sql`coalesce(${usage.scopeFeeUsd}, ${usage.costUsd} - ${recordedCloudCost})`;
  const rows = await db.select({
    overall: sql<number>`grouping(${usage.gpuType})`.mapWith(Number),
    gpuType: usage.gpuType,
    jobs: countDistinct(usage.jobId),
    completed: sql`count(distinct ${usage.jobId}) filter (where ${jobs.status} = 'completed')`.mapWith(Number),
    failed: sql`count(distinct ${usage.jobId}) filter (where ${jobs.status} = 'failed')`.mapWith(Number),
    seconds: sql`coalesce(sum(${usage.gpuSeconds}), 0)`.mapWith(Number),
    cost: sql<string>`round(coalesce(sum(${usage.costUsd}), 0), 2)::text`,
    cloud: sql<string>`round(coalesce(sum(${recordedCloudCost}), 0), 2)::text`,
    fee: sql<string>`round(coalesce(sum(${fee}), 0), 2)::text`,
  }).from(usage).innerJoin(jobs, eq(jobs.id, usage.jobId)).where(where)
    .groupBy(sql`grouping sets ((), (${usage.gpuType}))`);

  const total = rows.find(row => row.overall === 1)!;
  return {
    period: { start: start.toISOString(), end: new Date(endExclusive.getTime() - 1).toISOString() },
    summary: {
      totalJobs: total.jobs, completedJobs: total.completed, failedJobs: total.failed,
      totalGpuSeconds: total.seconds, totalGpuMinutes: Number((total.seconds / 60).toFixed(2)),
      totalCloudCostUsd: total.cloud, totalScopeFeeUsd: total.fee, totalCostUsd: total.cost,
    },
    byGpuType: rows.filter(row => !row.overall).map(row => ({
      gpuType: row.gpuType ?? 'unknown', jobs: row.jobs, gpuSeconds: row.seconds, costUsd: row.cost,
    })).sort((a, b) => a.gpuType.localeCompare(b.gpuType)),
  };
}
