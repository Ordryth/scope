import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  cloudConnections as connections,
  desktopSessions as sessions,
  desktopTemplates as templates,
  organizations,
  type Database,
} from '@scope/db';
import { active, desktopProviders, startDesktop, totals } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { authorize } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { awsCredentials, quotaCheck } from '../../services/connections.js';
import { reserveWorkspace } from '../../services/workspace-budget.js';
import { checkMemberBudget } from '../../services/team-usage.js';
import {
  digest,
  secret,
  inspectConnection,
  viewerConfig,
  type InspectConnection,
} from '../../services/desktop-cloud.js';
import { reachable, registerSignaling } from './signaling.js';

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
export function registerDesktop(
  app: FastifyInstance,
  db: Database,
  inspect: InspectConnection = inspectConnection,
) {
  const read = { onRequest: authorize(db, 'desktop:read') },
    write = { onRequest: authorize(db, 'desktop:write') };
  registerSignaling(app, db);
  app.get('/desktop/templates', read, () => db.select().from(templates).orderBy(asc(templates.name)));
  app.get('/desktop/gpus', read, async (r) => {
    const rows = await db
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.orgId, r.orgId),
          eq(connections.status, 'verified'),
          isNull(connections.removedAt),
          inArray(connections.provider, [...desktopProviders]),
        ),
      )
      .orderBy(asc(connections.name));
    const catalog = await Promise.all(
      rows.map(async (c) => {
        const connection = { id: c.id, name: c.name, provider: c.provider, region: c.region };
        try {
          const offers = await inspect(c);
          let issue: string | undefined;
          try {
            viewerConfig();
          } catch {
            issue = 'The SCOPE operator must configure HTTPS and TURN to enable browser access.';
          }
          if (!issue && !offers.some((o) => o.templates.length))
            issue = 'Update the connection worker and enable a published desktop template.';

          return {
            connection: { ...connection, issue },
            gpus: offers.map((o) => ({
              connectionId: c.id,
              name: c.name,
              provider: c.provider,
              region: c.region,
              gpuType: o.gpuType,
              instanceType: o.instanceType,
              cards: o.cards,
              vramGb: o.vramGb,
              diskGb: o.diskGb,
              hourlyUsd: o.hourlyUsd,
              available: !issue && o.templates.length > 0,
              templates: issue ? [] : o.templates,
            })),
          };
        } catch (e) {
          return {
            connection: {
              ...connection,
              issue:
                e instanceof ApiError
                  ? e.message
                  : 'Could not read this GPU pool. Test the cloud connection and retry.',
            },
            gpus: [],
          };
        }
      }),
    );
    return {
      connections: catalog.map((c) => c.connection),
      gpus: catalog.flatMap((c) => c.gpus).sort((a, b) => a.hourlyUsd - b.hourlyUsd),
    };
  });
  app.get('/desktop/sessions', read, async (r) =>
    (await db.select().from(sessions).where(owner(r)).orderBy(desc(sessions.createdAt)).limit(100)).map(
      present,
    ),
  );
  async function details(r: FastifyRequest) {
    const [s] = await db
      .select()
      .from(sessions)
      .where(and(owner(r), eq(sessions.id, sessionId(r))));
    if (!s) throw missing();
    return present(s);
  }
  app.get('/desktop/sessions/:id', read, details);
  async function start(r: FastifyRequest, reply: FastifyReply, input: unknown, cards?: number) {
    owner(r);
    const body = validate(startDesktop, input);
    const result = await db.transaction(async (tx) => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, r.orgId)).for('update');
      const [c] = await tx
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.id, body.connectionId),
            eq(connections.orgId, r.orgId),
            eq(connections.status, 'verified'),
            isNull(connections.removedAt),
            inArray(connections.provider, [...desktopProviders]),
          ),
        )
        .for('share');
      const [t] = await tx.select().from(templates).where(eq(templates.id, body.templateId));
      if (!c || !t)
        throw new ApiError('CONFLICT', 'Verify your cloud connection and choose an available template.');
      const { origin } = viewerConfig();
      const pool = (await inspect(c))
        .filter(
          (o) =>
            o.gpuType.toLowerCase() === body.gpuType.toLowerCase() &&
            (!body.instanceType || o.instanceType === body.instanceType) &&
            (cards === undefined || cards === o.cards) &&
            o.vramGb >= t.minVramGb &&
            o.diskGb >= t.minDiskGb &&
            o.templates.includes(body.templateId) &&
            o.hourlyUsd <= (body.maxHourlyUsd ?? Infinity),
        )
        .sort((a, b) => a.hourlyUsd - b.hourlyUsd)[0];
      if (!pool) throw new ApiError('CONFLICT', 'No matching desktop offer at the selected rate.');
      if (c.provider === 'aws' && pool.aws) {
        const quota = await quotaCheck(c.region, pool.instanceType, false, awsCredentials(c)).catch(() => {
          throw new ApiError('CONFLICT', 'Could not check the AWS GPU quota. Test the connection and retry.');
        });
        if (!quota.available)
          throw new ApiError(
            'CONFLICT',
            `The AWS pool needs ${quota.required} vCPUs. Its regional quota is ${quota.limit}.`,
          );
      }
      await reserveWorkspace(tx, r.orgId, (pool.hourlyUsd * body.maxHours).toFixed(6));
      await checkMemberBudget(tx, r.orgId, r.userId, pool.hourlyUsd * body.maxHours);
      const token = secret();
      const [s] = await tx
        .insert(sessions)
        .values({
          plan: { image: pool.images[body.templateId], aws: pool.aws, origin, token },
          workerDigest: digest(token),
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
  }
  app.post('/desktop/start', write, (r, reply) => start(r, reply, r.body));
  async function stop(r: FastifyRequest) {
    const where = and(owner(r), eq(sessions.id, sessionId(r)));
    // An unclaimed request has no provider resource to release.
    const [changed] = await db
      .update(sessions)
      .set({
        status: sql`case when ${sessions.status} = 'pending' then 'stopped' else 'stopping' end`,
        stoppedAt: sql`case when ${sessions.status} = 'pending' then now() else ${sessions.stoppedAt} end`,
        ticketDigest: null,
        plan: sql`case when ${sessions.status}='pending' then null else ${sessions.plan} end`,
        workerDigest: sql`case when ${sessions.status}='pending' then null else ${sessions.workerDigest} end`,
        ticketExpiresAt: null,
        viewerDigest: null,
        negotiation: null,
        nextPollAt: new Date(),
      })
      .where(and(where, inArray(sessions.status, active)))
      .returning();
    const s = changed ?? (await db.select().from(sessions).where(where))[0];
    if (!s) throw missing();
    return present(s);
  }
  app.post('/desktop/sessions/:id/stop', write, stop);
  app.post('/desktop/sessions/:id/connect', write, async (r, reply) => {
    const ticket = randomBytes(32).toString('base64url');
    const [s] = await db
      .update(sessions)
      .set({ ticketDigest: digest(ticket), ticketExpiresAt: new Date(Date.now() + 45000) })
      .where(and(owner(r), eq(sessions.id, sessionId(r)), reachable))
      .returning();
    if (!s) throw new ApiError('CONFLICT', 'Desktop is unavailable. Refresh its status.');
    return reply
      .header('Cache-Control', 'no-store')
      .send({ connectUrl: viewerConfig().origin + '/desktop/view/' + s.id + '#' + ticket, expiresIn: 45 });
  });
  return { start, details, stop };
}
