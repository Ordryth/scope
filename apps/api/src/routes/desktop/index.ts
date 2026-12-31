import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  cloudConnections as connections,
  desktopGateways as gateways,
  desktopSessions as sessions,
  desktopTemplates as templates,
  type Database,
} from '@scope/db';
import { active, desktopOffers, desktopProviders, gatewayOrigin, startDesktop, totals } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { reserveWorkspace } from '../../services/connected-submit.js';
import { digest, registerDesktopGateway } from './gateway.js';

const missing = () => new ApiError('NOT_FOUND', 'Desktop session not found');
const sessionId = (r: FastifyRequest) => validate(z.object({ id: z.string().uuid() }), r.params).id;
function owner(r: FastifyRequest) {
  if (!r.userId)
    throw new ApiError('FORBIDDEN', 'Use your workspace sign-in or a personal API key for desktops.');
  return and(eq(sessions.orgId, r.orgId), eq(sessions.userId, r.userId));
}
function present(s: typeof sessions.$inferSelect) {
  return {
    id: s.id,
    status: s.status,
    error: s.error,
    provider: s.provider,
    region: s.region,
    gpuType: s.gpuType,
    instanceType: s.instanceType,
    cards: s.cards,
    templateId: s.templateId,
    connectionId: s.connectionId,
    hourlyUsd: Number(s.hourlyUsd),
    autoStopAfterMinutes: s.idleMinutes,
    expiresAt: s.expiresAt,
    createdAt: s.createdAt,
    startedAt: s.startedAt,
    stoppedAt: s.stoppedAt,
    ...totals(s.startedAt, s.stoppedAt, s.hourlyUsd),
  };
}
export function registerDesktop(app: FastifyInstance, db: Database) {
  const read = { onRequest: authorize(db, 'desktop:read') },
    write = { onRequest: authorize(db, 'desktop:write') };
  registerDesktopGateway(app, db);
  app.get('/desktop/templates', read, () => db.select().from(templates).orderBy(asc(templates.name)));
  app.get('/desktop/offers', read, async (r) => {
    const rows = await db
      .select({
        id: connections.id,
        name: connections.name,
        provider: connections.provider,
        region: connections.region,
        offers: gateways.offers,
      })
      .from(connections)
      .innerJoin(gateways, eq(connections.id, gateways.connectionId))
      .where(
        and(
          eq(connections.orgId, r.orgId),
          eq(connections.status, 'verified'),
          isNull(connections.removedAt),
          gt(gateways.seenAt, new Date(Date.now() - 60000)),
        ),
      );
    return rows
      .flatMap((c) =>
        desktopOffers
          .parse(c.offers)
          .map((o) => ({ ...o, connectionId: c.id, name: c.name, region: c.region, provider: c.provider })),
      )
      .sort((a, b) => a.hourlyUsd - b.hourlyUsd);
  });
  app.post('/desktop/connections/:id/pair', { onRequest: authorize(db, '*') }, async (r, reply) => {
    const id = sessionId(r);
    const { origin } = validate(z.object({ origin: gatewayOrigin }).strict(), r.body);
    if (process.env.NODE_ENV === 'production' && new URL(origin).protocol !== 'https:')
      throw new ApiError('CONFLICT', 'Use an HTTPS desktop gateway for this installation.');
    const token = 'scp_desktop_' + randomBytes(32).toString('base64url');
    const c = await db.transaction(async (tx) => {
      const [c] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.id, id),
            eq(connections.orgId, r.orgId),
            eq(connections.status, 'verified'),
            isNull(connections.removedAt),
          ),
        )
        .for('update');
      if (!c || !desktopProviders.some((p) => p === c.provider))
        throw new ApiError('CONFLICT', 'Choose a verified supported connection.');
      const [busy] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.connectionId, id), inArray(sessions.status, active)))
        .limit(1);
      if (busy)
        throw new ApiError('CONFLICT', 'Stop active desktops before replacing their gateway pairing.');
      const conf = { origin, tokenDigest: digest(token), seenAt: null, offers: [], runnerId: null };
      await tx
        .insert(gateways)
        .values({ connectionId: id, ...conf })
        .onConflictDoUpdate({ target: gateways.connectionId, set: conf });
      return c;
    });
    return reply
      .code(201)
      .header('Cache-Control', 'no-store')
      .send({
        connectionId: id,
        provider: c.provider,
        region: c.region,
        account: c.account,
        apiOrigin: process.env.SCOPE_PUBLIC_ORIGIN,
        gatewayOrigin: origin,
        token,
      });
  });
  app.get('/desktop/sessions', read, async (r) =>
    (await db.select().from(sessions).where(owner(r)).orderBy(desc(sessions.createdAt)).limit(100)).map(
      present,
    ),
  );
  app.get('/desktop/sessions/:id', read, async (r) => {
    const [s] = await db
      .select()
      .from(sessions)
      .where(and(owner(r), eq(sessions.id, sessionId(r))));
    if (!s) throw missing();
    return present(s);
  });
  app.post('/desktop/start', write, async (r, reply) => {
    owner(r);
    const body = validate(startDesktop, r.body);
    const result = await db.transaction(async (tx) => {
      const [c] = await tx
        .select({ provider: connections.provider, region: connections.region, offers: gateways.offers })
        .from(connections)
        .innerJoin(gateways, eq(connections.id, gateways.connectionId))
        .where(
          and(
            eq(connections.id, body.connectionId),
            eq(connections.orgId, r.orgId),
            isNull(connections.removedAt),
            eq(connections.status, 'verified'),
            gt(gateways.seenAt, new Date(Date.now() - 60000)),
          ),
        )
        .for('share');
      const [t] = await tx.select().from(templates).where(eq(templates.id, body.templateId));
      if (!c || !t) throw new ApiError('CONFLICT', 'Desktop gateway offline or template unavailable.');
      const pool = desktopOffers
        .parse(c.offers)
        .filter(
          (o) =>
            o.gpuType.toLowerCase() === body.gpuType.toLowerCase() &&
            (!body.instanceType || o.instanceType === body.instanceType) &&
            o.vramGb >= t.minVramGb &&
            o.diskGb >= t.minDiskGb &&
            o.templates.includes(body.templateId) &&
            o.hourlyUsd <= (body.maxHourlyUsd ?? Infinity),
        )
        .sort((a, b) => a.hourlyUsd - b.hourlyUsd)[0];
      if (!pool) throw new ApiError('CONFLICT', 'No matching desktop offer at the selected rate.');
      await reserveWorkspace(tx, r.orgId, (pool.hourlyUsd * body.maxHours).toFixed(6));
      const [s] = await tx
        .insert(sessions)
        .values({
          orgId: r.orgId,
          userId: r.userId!,
          connectionId: body.connectionId,
          provider: c.provider,
          region: c.region,
          gpuType: pool.gpuType,
          instanceType: pool.instanceType,
          cards: pool.cards,
          templateId: t.id,
          hourlyUsd: String(pool.hourlyUsd),
          idleMinutes: body.autoStopAfterMinutes,
          expiresAt: new Date(Date.now() + body.maxHours * 3600000),
        })
        .onConflictDoNothing()
        .returning();
      if (!s) throw new ApiError('CONFLICT', 'You already have an active desktop. Open it or stop it first.');
      return present(s);
    });
    return reply.code(202).send(result);
  });
  app.post('/desktop/sessions/:id/stop', write, async (r) => {
    const where = and(owner(r), eq(sessions.id, sessionId(r)));
    // A gateway must claim provisioning before it may contact a cloud provider.
    const [changed] = await db
      .update(sessions)
      .set({
        status: sql`case when ${sessions.status} = 'pending' then 'stopped' else 'stopping' end`,
        stoppedAt: sql`case when ${sessions.status} = 'pending' then now() else ${sessions.stoppedAt} end`,
        ticketDigest: null,
        ticketExpiresAt: null,
      })
      .where(and(where, inArray(sessions.status, active)))
      .returning();
    const s = changed ?? (await db.select().from(sessions).where(where))[0];
    if (!s) throw missing();
    return present(s);
  });
  app.post('/desktop/sessions/:id/connect', write, async (r, reply) => {
    const ticket = randomBytes(32).toString('base64url');
    const [s] = await db
      .update(sessions)
      .set({ ticketDigest: digest(ticket), ticketExpiresAt: new Date(Date.now() + 45000) })
      .where(
        and(
          owner(r),
          eq(sessions.id, sessionId(r)),
          eq(sessions.status, 'running'),
          gt(sessions.expiresAt, new Date()),
          sql`exists(select 1 from desktop_gateways g join cloud_connections c on c.id=g.connection_id
        where c.id=${sessions.connectionId} and c.status='verified' and c.removed_at is null and g.seen_at > now() - interval '60 seconds')`,
        ),
      )
      .returning();
    if (!s) throw new ApiError('CONFLICT', 'Desktop is unavailable. Refresh its status.');
    const [gateway] = await db
      .select({ origin: gateways.origin })
      .from(gateways)
      .where(eq(gateways.connectionId, s.connectionId));
    return reply
      .header('Cache-Control', 'no-store')
      .send({ connectUrl: gateway!.origin + '/connect#' + s.id + '.' + ticket, expiresIn: 45 });
  });
}
