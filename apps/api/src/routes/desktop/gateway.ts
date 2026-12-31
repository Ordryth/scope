import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { active, desktopOffers } from '@scope/desktop';
import {
  cloudConnections as connections,
  desktopGateways as gateways,
  desktopSessions as sessions,
  type Database,
} from '@scope/db';
import { ApiError } from '@scope/shared';
import { validate } from '../../middleware/validate.js';

export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const states = ['provisioning', 'starting', 'running', 'stopping', 'stopped', 'failed'] as const;
const previous: Record<(typeof states)[number], readonly string[]> = {
  provisioning: ['pending', 'provisioning'],
  starting: ['provisioning', 'starting'],
  running: ['starting', 'running'],
  stopping: active,
  stopped: ['stopping'],
  failed: ['stopping'],
};
export function registerDesktopGateway(app: FastifyInstance, db: Database) {
  const root = '/desktop/gateways/:connectionId';
  async function authenticate(r: FastifyRequest) {
    const { connectionId } = validate(z.object({ connectionId: z.string().uuid() }), r.params);
    const token = /^Bearer (scp_desktop_[A-Za-z0-9_-]{43})$/.exec(r.headers.authorization ?? '')?.[1];
    if (!token) throw new ApiError('UNAUTHORIZED', 'Invalid desktop gateway credential');
    const [c] = await db
      .select({
        id: connections.id,
        orgId: connections.orgId,
        removed: connections.removedAt,
        status: connections.status,
      })
      .from(gateways)
      .innerJoin(connections, eq(gateways.connectionId, connections.id))
      .where(and(eq(gateways.connectionId, connectionId), eq(gateways.tokenDigest, digest(token))));
    if (!c) throw new ApiError('UNAUTHORIZED', 'Invalid desktop gateway credential');
    return c;
  }
  app.post(root + '/poll', async (r) => {
    const c = await authenticate(r);
    const { instance, offers } = validate(
      z.object({ instance: z.string().uuid(), offers: desktopOffers }).strict(),
      r.body,
    );
    return db.transaction(async (tx) => {
      const [g] = await tx
        .update(gateways)
        .set({ runnerId: instance, offers, seenAt: new Date() })
        .where(
          and(
            eq(gateways.connectionId, c.id),
            or(isNull(gateways.runnerId), eq(gateways.runnerId, instance)),
          ),
        )
        .returning({ id: gateways.connectionId });
      if (!g) throw new ApiError('CONFLICT', 'Use the paired gateway state directory.');
      const own = and(
        eq(sessions.connectionId, c.id),
        eq(sessions.orgId, c.orgId),
        inArray(sessions.status, active),
      );
      await tx
        .update(sessions)
        .set({ status: 'stopping', ticketDigest: null })
        .where(
          and(own, c.removed || c.status !== 'verified' ? undefined : sql`${sessions.expiresAt} <= now()`),
        );
      const rows = await tx
        .select({
          id: sessions.id,
          status: sessions.status,
          instanceType: sessions.instanceType,
          templateId: sessions.templateId,
          gpuType: sessions.gpuType,
          cards: sessions.cards,
          hourlyUsd: sessions.hourlyUsd,
          idleMinutes: sessions.idleMinutes,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .where(own);
      return { sessions: rows };
    });
  });
  const params = z.object({ id: z.string().uuid() });
  app.post(root + '/sessions/:id/state', async (r, reply) => {
    const c = await authenticate(r),
      { id } = validate(params, r.params);
    const { status, error, activity } = validate(
      z
        .object({
          status: z.enum(states),
          error: z.string().max(300).optional(),
          activity: z.boolean().optional(),
        })
        .strict(),
      r.body,
    );
    const [s] = await db
      .update(sessions)
      .set({
        status,
        ...(status === 'provisioning' && { startedAt: sql`coalesce(${sessions.startedAt},now())` }),
        ...(status === 'running' && activity && { lastActivityAt: new Date() }),
        ...(['failed', 'stopped'].includes(status) && { stoppedAt: new Date(), ticketDigest: null }),
        ...(error && { error }),
      })
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.orgId, c.orgId),
          eq(sessions.connectionId, c.id),
          inArray(sessions.status, [...previous[status]]),
        ),
      )
      .returning({ id: sessions.id });
    if (!s) throw new ApiError('CONFLICT', 'Session state changed. Poll again.');
    return reply.code(204).send();
  });
  app.post(root + '/sessions/:id/redeem', async (r, reply) => {
    const c = await authenticate(r),
      { id } = validate(params, r.params);
    const { ticket } = validate(
      z.object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
      r.body,
    );
    const [s] =
      !c.removed && c.status === 'verified'
        ? await db
            .update(sessions)
            .set({ ticketDigest: null, ticketExpiresAt: null, lastActivityAt: new Date() })
            .where(
              and(
                eq(sessions.id, id),
                eq(sessions.orgId, c.orgId),
                eq(sessions.connectionId, c.id),
                eq(sessions.status, 'running'),
                eq(sessions.ticketDigest, digest(ticket)),
                gt(sessions.ticketExpiresAt, new Date()),
                gt(sessions.expiresAt, new Date()),
              ),
            )
            .returning({ id: sessions.id })
        : [];
    if (!s) throw new ApiError('FORBIDDEN', 'Open your desktop again to obtain a fresh ticket.');
    return reply.code(204).send();
  });
}
