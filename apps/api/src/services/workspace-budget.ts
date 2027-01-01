import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { organizations, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { recordedCloudCost } from './usage.service.js';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export async function reserveWorkspace(tx: Tx, orgId: string, reserve: string, maxCostUsd?: number, maxDailyCostUsd?: number) {
  const [org] = await tx.select({preferences:organizations.gpuPreferences, archivedAt:organizations.archivedAt}).from(organizations)
    .where(eq(organizations.id,orgId)).for('update');
  if (!org || org.archivedAt) throw new ApiError('FORBIDDEN', 'Workspace is inactive.');
  const limits = org.preferences ?? {};
  // Desktops and jobs draw on the same workspace concurrency and spending limits.
  const sessionSpend = (period: 'day'|'month', table: 'desktop_sessions' | 'ssh_workstations') => sql`(select coalesce(sum(hourly_usd *
    greatest(0,extract(epoch from (coalesce(stopped_at,greatest(expires_at,now())) -
      greatest(coalesce(started_at,case when stopped_at is null then created_at else stopped_at end),
        date_trunc(${period},now() at time zone 'UTC') at time zone 'UTC'))))/3600),0)
    from ${sql.identifier(table)} where org_id=${orgId} and (stopped_at is null or stopped_at >=
      date_trunc(${period},now() at time zone 'UTC') at time zone 'UTC'))`;
  if (typeof limits.budget_limit_per_job === 'number' && Number(reserve) > limits.budget_limit_per_job)
    throw new ApiError('CONFLICT','Projected charge exceeds the workspace per-job GPU budget.');
  const daily = Math.min(maxDailyCostUsd ?? Infinity, Number(limits.budget_limit_daily ?? Infinity));
  if (Number.isFinite(daily)) {
    const [day] = await tx.execute(sql`select
      (select coalesce(sum(reserved_usd),0) from jobs where org_id=${orgId} and status in ('pending','queued','running','interrupted')) +
      (select coalesce(sum(${recordedCloudCost}),0) from usage_records where org_id=${orgId}
        and recorded_at >= date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') +
        ${sessionSpend('day', 'desktop_sessions')} + ${sessionSpend('day', 'ssh_workstations')} as committed`);
    if (Number(day?.committed) + Number(reserve) > daily)
      throw new ApiError('CONFLICT','Daily GPU budget would be exceeded including active job reservations.');
  }
  const cap = z.coerce
    .number()
    .positive()
    .parse(process.env.SCOPE_WORKSPACE_MONTHLY_USD ?? 100);
  const maxJobs = z.coerce
    .number()
    .int()
    .positive()
    .parse(process.env.SCOPE_WORKSPACE_ACTIVE_JOBS ?? 2);
  const [totals] = await tx.execute(sql`select count(*)::int + (select count(*) from desktop_sessions where org_id=${orgId}
      and stopped_at is null) + (select count(*) from ssh_workstations where org_id=${orgId}
      and stopped_at is null) as active,coalesce(sum(reserved_usd),0) +
      ${sessionSpend('month', 'desktop_sessions')} + ${sessionSpend('month', 'ssh_workstations')} +
      (select coalesce(sum(${recordedCloudCost}),0) from usage_records where org_id=${orgId}
      and recorded_at >= date_trunc('month',now() at time zone 'UTC') at time zone 'UTC') as spent
      from jobs where org_id=${orgId} and status in ('pending','queued','running','interrupted')`);
  if (Number(totals?.active) >= maxJobs)
    throw new ApiError('CONFLICT', 'Workspace active job limit reached');
  if (
    Number(reserve) + Number(totals?.spent) > cap ||
    (maxCostUsd !== undefined && Number(reserve) > maxCostUsd)
  )
    throw new ApiError(
      'CONFLICT',
      'Maximum projected execution charges exceed the workspace or job budget',
    );
}
