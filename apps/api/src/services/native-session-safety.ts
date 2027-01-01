import { createHash, randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { organizations, users, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { teamUsage } from './team-usage.js';

declare module 'fastify' {
  interface FastifyRequest { nativeLaunchIntent?: unknown }
}

export const runtimeMinutes = z.number().int().min(1).max(1440);
export const extensionRequest = z.object({ minutes: runtimeMinutes, expectedExpiresAt: z.iso.datetime() }).strict();
export const defaultRuntimeMinutes = 60;
export const stopPending = 'Termination is unconfirmed. The machine may still be billing. SCOPE will retry.';
export const launchPending = 'The launch result is unconfirmed. The machine may be billing. SCOPE is checking the provider.';
export const reconciliationDelay = 10_000;

export function nativeIntent(request: FastifyRequest, userId: string, input: unknown) {
  const key = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional().safeParse(request.headers['idempotency-key']);
  if (!key.success) throw new ApiError('BAD_REQUEST', 'Invalid Idempotency-Key.');
  if (!key.data) return { id: randomUUID(), hash: null };
  const raw = createHash('sha256').update(JSON.stringify([userId, key.data])).digest('hex');
  const id = raw.slice(0, 8) + '-' + raw.slice(8, 12) + '-8' + raw.slice(13, 16) + '-8' + raw.slice(17, 20) + '-' + raw.slice(20, 32);
  const hash = createHash('sha256').update(JSON.stringify(request.nativeLaunchIntent ?? input)).digest('hex');
  return { id, hash };
}

export function checkLaunchReplay(saved: { launchHash: string | null }, hash: string | null) {
  if (!hash || saved.launchHash !== hash)
    throw new ApiError('CONFLICT', 'This Idempotency-Key was already used for a different launch.');
}

export function nextDeadline(minutes: number, from = new Date()) {
  return new Date(from.getTime() + minutes * 60_000);
}

export async function monthlyStopRequired(db: Database, orgId: string, userId: string) {
  const [policy] = await db.select({ action: organizations.monthlyLimitAction, limit: users.monthlyLimitCents })
    .from(organizations).innerJoin(users, eq(users.orgId, organizations.id))
    .where(and(eq(organizations.id, orgId), eq(users.id, userId), isNull(users.removedAt)));
  if (policy?.action !== 'stop' || policy.limit === null || policy.limit === undefined) return false;
  return (await teamUsage(db, orgId, userId)).reduce((sum, row) => sum + row.spentUsd, 0) >= policy.limit / 100;
}

export async function enforcePairedBudgets(db: Database) {
  const rows = await db.execute(sql`
    select distinct s.org_id, s.user_id from (
      select org_id,user_id from desktop_sessions where status in ('provisioning','starting','running')
      union all select org_id,user_id from ssh_workstations where status in ('starting','running')
    ) s join organizations o on o.id=s.org_id join users u on u.id=s.user_id and u.org_id=s.org_id
    where o.monthly_limit_action='stop' and u.monthly_limit_cents is not null`);
  for (const row of rows) {
    const { org_id: orgId, user_id: userId } = row;
    if (typeof orgId !== 'string' || typeof userId !== 'string' || !await monthlyStopRequired(db, orgId, userId)) continue;
    await db.transaction(async tx => {
      await tx.execute(sql`update desktop_sessions set status='stopping', error=${stopPending}
        where org_id=${orgId} and user_id=${userId} and status in ('provisioning','starting','running')`);
      await tx.execute(sql`update ssh_workstations set status='stopping', host=null, error=${stopPending}
        where org_id=${orgId} and user_id=${userId} and status in ('starting','running')`);
    });
  }
}
