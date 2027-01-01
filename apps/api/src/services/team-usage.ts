import { and, eq, isNull, sql } from 'drizzle-orm';
import { organizations, users, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { recordedCloudCost, usageNow } from './usage.service.js';

type Reader = Pick<Database, 'execute'>;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export const minimumSeconds = { aws: 60, runpod: 1 } as const;

export function extensionCostUsd(provider: keyof typeof minimumSeconds,
  session: { startedAt: Date | null; expiresAt: Date; hourlyUsd: string }, expiresAt: Date) {
  // A delayed launch can put the original deadline inside the minimum already billed.
  const deadline = session.expiresAt.getTime();
  const minimumEnd = session.startedAt ? session.startedAt.getTime() + minimumSeconds[provider] * 1000 : deadline;
  const additionalMs = Math.max(0, expiresAt.getTime() - Math.max(deadline, minimumEnd));
  return Number(session.hourlyUsd) * additionalMs / 3_600_000;
}

export async function teamUsage(db: Reader, orgId: string, userId?: string) {
  const owner = userId ? sql`and user_id=${userId}` : sql``;
  const rows = await db.execute(sql`
    with bounds as (
      select date_trunc('month', ${usageNow} at time zone 'UTC') at time zone 'UTC' as since
    ), sessions as (
      select user_id,'runpod' as provider,hourly_usd,status,created_at,started_at,stopped_at,expires_at,
        ${minimumSeconds.runpod}::int as minimum
        from runpod_sessions where org_id=${orgId} ${owner}
      union all
      select user_id,'aws',hourly_usd,status,created_at,started_at,stopped_at,expires_at,
        ${minimumSeconds.aws}::int
        from aws_notebook_sessions where org_id=${orgId} ${owner}
      union all
      select user_id,provider,hourly_usd,status,created_at,started_at,stopped_at,expires_at,0
        from desktop_sessions where org_id=${orgId} ${owner}
      union all
      select user_id,provider,hourly_usd,status,created_at,started_at,stopped_at,expires_at,0
        from ssh_workstations where org_id=${orgId} ${owner}
    ), billing as (
      select *, started_at + make_interval(secs => minimum) as minimum_end from sessions
    ), session_cost as (
      select user_id,provider,
        case when started_at is null then 0 else hourly_usd * greatest(0, extract(epoch from
          greatest(coalesce(stopped_at, ${usageNow}), minimum_end) - greatest(started_at, since))) / 3600 end as spent,
        case when status in ('pending','provisioning','starting','running','stopping') then
          hourly_usd * (case
            when expires_at is not null then greatest(0, extract(epoch from expires_at -
              case when minimum = 0 then ${usageNow}
                   when started_at is null then created_at
                   else greatest(${usageNow}, minimum_end) end))
            when started_at is null then minimum else 0 end) / 3600 else 0 end as reserved
      from billing cross join bounds
    ), all_cost as (
      select * from session_cost
      union all
      select j.user_id,coalesce(usage_records.provider,'unknown'),${recordedCloudCost},0
        from usage_records join jobs j on j.id=usage_records.job_id cross join bounds
        where usage_records.org_id=${orgId} and usage_records.recorded_at>=since ${userId ? sql`and j.user_id=${userId}` : sql``}
      union all
      select user_id,coalesce(provider_used,'unknown'),0,coalesce(reserved_usd,0)
        from jobs where org_id=${orgId} ${owner} and status in ('pending','queued','running','interrupted')
    )
    select user_id,provider,sum(spent)::float8 as spent,sum(reserved)::float8 as reserved
    from all_cost group by user_id,provider`);
  return rows.map(row => ({ userId: typeof row.user_id === 'string' ? row.user_id : null,
    provider: String(row.provider), spentUsd: Number(row.spent), reservedUsd: Number(row.reserved) }));
}

export async function checkMemberBudget(tx: Tx, orgId: string, userId: string | null | undefined, proposedUsd = 0) {
  if (!userId) return;
  const [member] = await tx.select({ role: users.role, limit: users.monthlyLimitCents }).from(users)
    .innerJoin(organizations, eq(organizations.id, users.orgId))
    .where(and(eq(users.id, userId), eq(users.orgId, orgId), isNull(users.removedAt), isNull(organizations.archivedAt)))
    .for('update', { of: users });
  if (!member || member.role === 'viewer') throw new ApiError('FORBIDDEN', 'This workspace membership cannot launch GPU work.');
  if (member.limit === null) return false;
  const cost = (await teamUsage(tx, orgId, userId)).reduce((sum, row) => sum + row.spentUsd + row.reservedUsd, 0);
  if (cost >= member.limit / 100 || cost + proposedUsd > member.limit / 100 + 1e-9)
    throw new ApiError('CONFLICT', 'This launch would exceed your monthly spending limit.');
  return true;
}

export async function hasTeamWork(db: Reader, orgId: string, userId?: string) {
  const member = userId ? sql`and user_id=${userId}` : sql``;
  const [row] = await db.execute(sql`select exists (
    select 1 from runpod_sessions where org_id=${orgId} ${member} and (status in ('starting','running','stopping') or cleanup_pending)
    union all select 1 from aws_notebook_sessions where org_id=${orgId} ${member} and (status in ('starting','running','stopping') or cleanup_pending)
    union all select 1 from desktop_sessions where org_id=${orgId} ${member} and stopped_at is null
    union all select 1 from ssh_workstations where org_id=${orgId} ${member} and stopped_at is null
    union all select 1 from jobs where org_id=${orgId} ${member} and status in ('pending','queued','running','interrupted')
  ) as active`);
  return row?.active === true;
}
