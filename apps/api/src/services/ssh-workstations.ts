import { and, eq, inArray } from 'drizzle-orm';
import { sshWorkstations as sessions, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import type { Connection } from './connections.js';
import { sshPublicKey } from './remote-access.js';
import { sshProviders } from './runner-profile.js';

export const sshActive = ['starting', 'running', 'stopping'];
export const sshTask = z.object({
  id: z.string().uuid(), provider: sshProviders, region: z.string(), gpuType: z.string(), cards: z.number(),
  instanceType: z.string(), hourlyUsd: z.number(), publicKey: sshPublicKey,
  status: z.string(), dispatchedAt: z.string().nullable(), expiresAt: z.string(),
});
type Session = typeof sessions.$inferSelect;
export const sshUpdate = z.discriminatedUnion('state', [
  z.object({ state: z.literal('claim') }),
  z.object({ state: z.literal('running'), host: z.ipv4() }),
  z.object({ state: z.literal('stopped') }),
  z.object({ state: z.literal('failed'), error: z.string().max(300) }),
]);

export function sshStatus(s: Session) {
  return sshActive.includes(s.status) && s.expiresAt <= new Date() ? 'stopping' : s.status;
}

export async function sshTasks(db: Database, connection: Connection) {
  const rows = await db.select().from(sessions).where(and(eq(sessions.connectionId, connection.id),
    eq(sessions.orgId, connection.orgId), inArray(sessions.status, sshActive)));
  return rows.map(s => sshTask.parse({
    ...s, status: connection.removedAt ? 'stopping' : sshStatus(s), hourlyUsd: Number(s.hourlyUsd),
    dispatchedAt: s.dispatchedAt?.toISOString() ?? null, expiresAt: s.expiresAt.toISOString(),
  }));
}

export async function updateSshWorkstation(db: Database, connection: Connection, id: string, event: z.infer<typeof sshUpdate>) {
  const own = and(eq(sessions.id, id), eq(sessions.orgId, connection.orgId), eq(sessions.connectionId, connection.id));
  return db.transaction(async tx => {
    const [s] = await tx.select().from(sessions).where(own).for('update');
    if (!s) throw new ApiError('NOT_FOUND', 'GPU workstation not found.');
    const now = new Date();
    if (event.state === 'claim') {
      if (connection.removedAt || connection.status !== 'verified' || s.dispatchedAt ||
          s.status !== 'starting' || s.expiresAt <= now) return { claimed: false };
      await tx.update(sessions).set({ dispatchedAt: now }).where(own);
      return { claimed: true };
    }
    if (!sshActive.includes(s.status)) return {};
    if (event.state === 'running') {
      if (s.dispatchedAt && !connection.removedAt && sshStatus(s) !== 'stopping') {
        await tx.update(sessions).set({ status: 'running', host: event.host, startedAt: s.startedAt ?? now }).where(own);
      }
    } else {
      await tx.update(sessions).set({
        status: event.state, host: null, stoppedAt: now,
        error: event.state === 'failed' ? event.error : s.error,
      }).where(own);
    }
    return {};
  });
}
