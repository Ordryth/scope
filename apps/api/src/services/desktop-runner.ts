import { z } from 'zod';
import { and, eq, inArray } from 'drizzle-orm';
import { active } from '@scope/desktop';
import { type Database, desktopSessions as sessions } from '@scope/db';
import { ApiError } from '@scope/shared';
import { type Connection } from './connections.js';
import { launchPlan } from './desktop-cloud.js';
import { desktopEnvironment, terminalFields } from './desktop-lifecycle.js';

export const desktopTask = z.object({
  id: z.string().uuid(),
  org: z.string().uuid(),
  status: z.string(),
  image: z.string(),
  templateId: z.string(),
  gpu: z.string(),
  cards: z.number(),
  instanceType: z.string(),
  hourlyUsd: z.number(),
  env: z.record(z.string(), z.string()),
  expiresAt: z.string(),
  remoteId: z.string().nullable(),
  dispatchedAt: z.string().nullable(),
});
export async function desktopTasks(db: Database, c: Connection) {
  const rows = await db
    .select()
    .from(sessions)
    .where(
      and(eq(sessions.connectionId, c.id), eq(sessions.orgId, c.orgId), inArray(sessions.status, active)),
    );
  return rows.map((s) => ({
    id: s.id,
    org: s.orgId,
    status: s.status,
    image: launchPlan.parse(s.plan).image,
    templateId: s.templateId,
    gpu: s.gpuType,
    cards: s.cards,
    instanceType: s.instanceType,
    hourlyUsd: Number(s.hourlyUsd),
    env: desktopEnvironment(s),
    expiresAt: s.expiresAt.toISOString(),
    remoteId: s.remoteId,
    dispatchedAt: s.dispatchedAt?.toISOString() ?? null,
  }));
}
export const desktopUpdate = z
  .object({
    state: z.enum(['claim', 'starting', 'stopping', 'stopped', 'failed']),
    remoteId: z.string().min(1).max(256).optional(),
    error: z.string().max(300).optional(),
  })
  .strict();
export async function updateRunnerDesktop(
  db: Database,
  c: Connection,
  id: string,
  event: z.infer<typeof desktopUpdate>,
) {
  const own = and(eq(sessions.id, id), eq(sessions.orgId, c.orgId), eq(sessions.connectionId, c.id));
  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(sessions).where(own).for('update');
    if (!s) throw new ApiError('NOT_FOUND', 'Desktop not found');
    if (event.state === 'claim') {
      if (s.status !== 'pending' || s.expiresAt <= new Date() || c.removedAt || c.status !== 'verified')
        return { claimed: false };
      await tx.update(sessions).set({ status: 'provisioning', dispatchedAt: new Date() }).where(own);
      return { claimed: true };
    }
    if (s.status === 'stopped' || s.status === 'failed') return {};
    const terminal = event.state === 'stopped' || event.state === 'failed';
    await tx
      .update(sessions)
      .set({
        status:
          event.state === 'starting' && ['running', 'stopping'].includes(s.status)
            ? s.status
            : event.state === 'stopped' && s.error
              ? 'failed'
              : event.state,
        ...(event.remoteId && { remoteId: event.remoteId }),
        ...(event.error && { error: event.error }),
        ...(terminal && { ...terminalFields, stoppedAt: new Date() }),
      })
      .where(own);
    return {};
  });
}
