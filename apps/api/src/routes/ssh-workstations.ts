import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { cloudConnections, organizations, sshWorkstations as sessions, type Database } from '@scope/db';
import { totals } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { localSshTools, sshPublicKey } from '../services/remote-access.js';
import { sshProviders, verifiedProfile } from '../services/runner-profile.js';
import { sshActive, sshStatus } from '../services/ssh-workstations.js';
import { reserveWorkspace } from '../services/workspace-budget.js';
import { checkMemberBudget } from '../services/team-usage.js';

const params = z.object({ id: z.string().uuid() });
const input = z.object({ connectionId: z.string().uuid(), gpuType: z.string(), instanceType: z.string(), cards: z.number().int().positive(),
  maxHourlyUsd: z.number().positive(), publicKey: sshPublicKey });
type Session = typeof sessions.$inferSelect;
function present(s: Session) {
  const hourlyUsd = Number(s.hourlyUsd);
  const status = sshStatus(s);
  return {
    id: s.id, provider: s.provider, gpuName: s.gpuType.toUpperCase(), region: s.region,
    accessMode: 'ssh', status, canStop: sshActive.includes(status), error: s.error,
    startedAt: s.startedAt, stoppedAt: s.stoppedAt, hourlyUsd, ...totals(s.startedAt, s.stoppedAt, s.hourlyUsd),
  };
}

export function sshWorkstationHandlers(db: Database) {
  function scope(request: FastifyRequest) {
    return and(eq(sessions.orgId, request.orgId), eq(sessions.userId, request.userId!),
      eq(sessions.id, validate(params, request.params).id));
  }
  async function read(request: FastifyRequest) {
    const [s] = await db.select().from(sessions).where(scope(request));
    if (!s) throw new ApiError('NOT_FOUND', 'GPU workstation not found.');
    return s;
  }
  return {
    async list(request: FastifyRequest) {
      const rows = await db.select().from(sessions).where(and(eq(sessions.orgId, request.orgId),
        eq(sessions.userId, request.userId!))).orderBy(desc(sessions.createdAt)).limit(20);
      return { sessions: rows.map(present) };
    },
    async start(request: FastifyRequest, reply: FastifyReply, body: unknown) {
      const selected = validate(input, body);
      const session = await db.transaction(async tx => {
        await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, request.orgId)).for('update');
        const [connection] = await tx.select().from(cloudConnections).where(and(eq(cloudConnections.id, selected.connectionId),
          eq(cloudConnections.orgId, request.orgId), isNull(cloudConnections.removedAt))).for('share');
        if (!connection || !sshProviders.safeParse(connection.provider).success)
          throw new ApiError('CONFLICT', 'Verify the SSH workstation connection.');
        const profile = verifiedProfile(connection);
        const hourlyUsd = profile.cards * profile.hourlyMicros / 1e6;
        if (!profile.workstation || profile.gpu !== selected.gpuType || profile.instanceType !== selected.instanceType ||
            profile.cards !== selected.cards || hourlyUsd > selected.maxHourlyUsd)
          throw new ApiError('CONFLICT', 'The runner’s SSH capability or rate changed. Refresh offers.');
        await reserveWorkspace(tx, request.orgId, hourlyUsd.toFixed(6));
        await checkMemberBudget(tx, request.orgId, request.userId, hourlyUsd);
        const [s] = await tx.insert(sessions).values({
          orgId: request.orgId, userId: request.userId!, connectionId: connection.id, provider: connection.provider,
          region: connection.region, gpuType: profile.gpu, instanceType: profile.instanceType, cards: profile.cards,
          hourlyUsd: hourlyUsd.toFixed(6), publicKey: selected.publicKey, expiresAt: new Date(Date.now() + 3_600_000),
        }).onConflictDoNothing().returning();
        if (!s) throw new ApiError('CONFLICT', 'Stop your active paired GPU workstation first.');
        return present(s);
      });
      return reply.code(202).send({ session });
    },
    async details(request: FastifyRequest) {
      const s = await read(request);
      const session = present(s);
      const alias = 'scope-' + s.id;
      const access = s.host && session.status === 'running' ? {
        sshCommand: 'ssh ubuntu@' + s.host,
        sshConfig: `Host ${alias}\n  HostName ${s.host}\n  User ubuntu`,
        sshHost: s.host, sshUser: 'ubuntu', sshPort: 22, ...localSshTools(alias),
      } : null;
      return { session, access };
    },
    async stop(request: FastifyRequest) {
      const s = await read(request);
      if (!sshActive.includes(s.status)) return { session: present(s) };
      const [updated] = await db.update(sessions).set({
        status: sql`case when ${sessions.dispatchedAt} is null then 'stopped' else 'stopping' end`,
        stoppedAt: sql`case when ${sessions.dispatchedAt} is null then now() else ${sessions.stoppedAt} end`, host: null,
      }).where(and(scope(request), inArray(sessions.status, sshActive))).returning();
      return { session: present(updated ?? await read(request)) };
    },
  };
}
