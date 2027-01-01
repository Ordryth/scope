import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { desktopSessions as sessions, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { digest, iceServer, secret } from '../../services/desktop-cloud.js';
import { validate } from '../../middleware/validate.js';

const uuid = z.string().uuid();
const sdp = z.string().min(1).max(32768);
const offer = z.object({ id: uuid, sdp });
const denied = () => new ApiError('FORBIDDEN', 'Desktop access expired. Open the session again.');
const verified = sql`exists(select 1 from cloud_connections c where c.id=${sessions.connectionId} and c.org_id=${sessions.orgId} and (c.status='verified' or (c.provider <> 'aws' and c.runner_digest is not null)) and c.removed_at is null)`;
export const reachable = and(eq(sessions.status, 'running'), sql`${sessions.expiresAt} > now()`, verified);
function identity(r: FastifyRequest, worker = false) {
  const { id } = validate(z.object({ id: uuid }), r.params);
  const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(r.headers.authorization ?? '')?.[1];
  if (!token) throw denied();
  return and(eq(sessions.id, id), eq(worker ? sessions.workerDigest : sessions.viewerDigest, digest(token)));
}
export function registerSignaling(app: FastifyInstance, db: Database) {
  const root = '/desktop/sessions/:id';
  app.post(root + '/redeem', async (r) => {
    const { id } = validate(z.object({ id: uuid }), r.params);
    const { ticket } = validate(z.object({ ticket: z.string().regex(/^[\w-]{43}$/) }), r.body);
    const viewer = secret();
    const [row] = await db
      .update(sessions)
      .set({ viewerDigest: digest(viewer), ticketDigest: null, ticketExpiresAt: null, negotiation: null })
      .where(
        and(
          eq(sessions.id, id),
          reachable,
          eq(sessions.ticketDigest, digest(ticket)),
          gt(sessions.ticketExpiresAt, new Date()),
        ),
      )
      .returning({ expires: sessions.expiresAt });
    if (!row) throw denied();
    return { viewer, iceServers: [iceServer(id, row.expires)] };
  });
  app.post(root + '/offer', async (r, reply) => {
    const o = validate(offer, r.body);
    const [row] = await db
      .update(sessions)
      .set({ negotiation: { ...o, answer: null } })
      .where(and(identity(r), reachable))
      .returning({ id: sessions.id });
    if (!row) throw denied();
    return reply.code(204).send();
  });
  app.get(root + '/answer', async (r) => {
    const [row] = await db
      .select({ negotiation: sessions.negotiation })
      .from(sessions)
      .where(and(identity(r), reachable));
    if (!row) throw denied();
    const n = row.negotiation as { id: string; answer: string | null } | null;
    return { id: n?.id, answer: n?.answer };
  });
  app.post(root + '/signal', async (r) => {
    const body = validate(
      z
        .object({
          seen: uuid.optional(),
          answer: offer.optional(),
          finished: z.boolean().optional(),
          error: z.literal('The desktop worker exited unsuccessfully.').optional(),
        })
        .strict(),
      r.body,
    );
    const where = identity(r, true);
    return db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          id: sessions.id,
          status: sessions.status,
          expires: sessions.expiresAt,
          negotiation: sessions.negotiation,
        })
        .from(sessions)
        .where(
          and(
            where,
            verified,
            inArray(sessions.status, ['provisioning', 'starting', 'running']),
            sql`${sessions.expiresAt} > now()`,
          ),
        )
        .for('update');
      if (!row) throw denied();
      const n = row.negotiation as { id: string; sdp: string; answer: string | null } | null;
      const answer = body.answer;
      if (body.finished || row.status !== 'running' || (answer && n?.id === answer.id && !n.answer))
        await tx
          .update(sessions)
          .set({
            status: body.finished ? 'stopping' : 'running',
            startedAt: sql`coalesce(${sessions.startedAt},now())`,
            ...(body.finished && body.error && { error: body.error }),
            ...(answer && n?.id === answer.id && { negotiation: { ...n, answer: answer.sdp } }),
          })
          .where(where);
      return {
        id: n?.id ?? null,
        offer: n && n.id !== body.seen ? { id: n.id, sdp: n.sdp } : null,
        accepted: !!(n && (n.answer || n.id === answer?.id)),
        iceServers: [iceServer(row.id, row.expires)],
      };
    });
  });
}
