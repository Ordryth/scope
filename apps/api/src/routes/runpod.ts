import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { organizations, runpodConnections as connections, runpodSessions as sessions, type Database } from '@scope/db';
import { totals } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { HttpError } from '../market/providers/contract.js';
import { validate } from '../middleware/validate.js';
import { decryptRunpod, encryptRunpod, runpod, runpodKeyContext as connectionContext, type SshEndpoint } from '../services/runpod-client.js';
import { sessionUser } from './identity.js';
import { accessMode, localSshTools } from '../services/remote-access.js';
import { lockWorkspaceAdmin, requireGpuAccess, requireWorkspaceAdmin } from '../middleware/auth.js';
import { checkMemberBudget, extensionCostUsd } from '../services/team-usage.js';
import { checkLaunchReplay, defaultRuntimeMinutes, extensionRequest, launchPending, monthlyStopRequired, nativeIntent, nextDeadline,
  reconciliationDelay, runtimeMinutes, stopPending } from '../services/native-session-safety.js';

type Session = typeof sessions.$inferSelect;
const active = ['starting', 'running', 'stopping'] as const;
const launchRecoveryMs = 5 * 60_000;
const activeFilter = (userId: string) => and(eq(sessions.userId, userId), inArray(sessions.status, [...active]));
const isActive = (s: Session) => active.some(status => status === s.status);
const params = z.object({ id: z.string().uuid() });
const passwordContext = (id: string) => 'runpod-jupyter:' + id;
const desktopContext = (id: string) => 'runpod-desktop:' + id;
const missing = () => new ApiError('NOT_FOUND', 'Runpod session not found.');

function present(s: Session) {
  const cost = totals(s.startedAt, s.stoppedAt, s.hourlyUsd);
  const hourlyRoundedUsd = Math.ceil(cost.runtimeSeconds / 3600) * Number(s.hourlyUsd);
  return {
    id: s.id,
    gpuName: s.gpuName,
    gpuId: s.gpuId,
    accessMode: s.accessMode,
    hourlyUsd: Number(s.hourlyUsd),
    status: s.status,
    canStop: isActive(s),
    expiresAt: s.expiresAt,
    error: s.error,
    startedAt: s.startedAt,
    stoppedAt: s.stoppedAt,
    ...cost,
    savingsUsd: Number(Math.max(0, hourlyRoundedUsd - cost.estimatedTotalCost).toFixed(6)),
  };
}

async function provider<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof HttpError && [401, 403].includes(error.status))
      throw new ApiError('BAD_REQUEST', 'Runpod rejected the key or its permissions. Check your Runpod credentials.');
    throw new ApiError('SERVICE_UNAVAILABLE', 'Runpod could not complete the request. Try again.');
  }
}

function validDate(value?: string | null) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

function hourlyRate(cost: number | undefined, quoted: string) {
  return typeof cost === 'number' && Number.isFinite(cost) && cost > 0 && cost < 1_000_000
    ? cost.toFixed(6) : quoted;
}

function sshCommand(ssh?: SshEndpoint | null) {
  if (ssh && (isIP(ssh.host) || ssh.host === 'ssh.runpod.io') &&
      /^[a-z0-9][a-z0-9_.-]*$/i.test(ssh.username) && Number.isInteger(ssh.port) && ssh.port > 0 && ssh.port <= 65535)
    return `ssh -p ${ssh.port} ${ssh.username}@${ssh.host}`;
  return null;
}

export function registerRunpod(app: FastifyInstance, db: Database) {
  async function owner(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to manage Runpod sessions.');
    return user;
  }

  async function getConnection(orgId: string) {
    const [record] = await db.select().from(connections).where(eq(connections.orgId, orgId)).orderBy(asc(connections.id)).limit(1);
    return record;
  }

  async function getSession(userId: string, request: FastifyRequest) {
    const { id } = validate(params, request.params);
    const [session] = await db.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, userId)));
    if (!session) throw missing();
    return session;
  }

  function update(s: Session, changes: Partial<Session>) {
    return db.update(sessions).set(changes)
      .where(and(
        eq(sessions.id, s.id), eq(sessions.status, s.status),
        eq(sessions.expiresAt, s.expiresAt),
        s.podId ? eq(sessions.podId, s.podId) : isNull(sessions.podId),
        s.startedAt ? eq(sessions.startedAt, s.startedAt) : isNull(sessions.startedAt),
        s.stoppedAt ? eq(sessions.stoppedAt, s.stoppedAt) : isNull(sessions.stoppedAt),
      ))
      .returning();
  }

  async function credential(s: Session) {
    const [connection] = await db.select().from(connections)
      .where(and(eq(connections.orgId, s.orgId), eq(connections.id, s.connectionId)));
    if (!connection)
      throw new ApiError('CONFLICT', 'The Runpod connection is unavailable.');
    return decryptRunpod(connection.encryptedKey, connectionContext(connection.userId));
  }

  app.get('/runpod/connection', async request => {
    const connection = await getConnection((await owner(request)).orgId);
    return { connection: connection ? { id: connection.id, verifiedAt: connection.verifiedAt, safetyWarning: connection.safetyWarning } : null };
  });

  app.post('/runpod/connection', { config: { rateLimit: { max: 10 } } }, async request => {
    const actor = await owner(request);
    requireWorkspaceAdmin(actor.role);
    const { apiKey } = validate(z.object({ apiKey: z.string().trim().min(1).max(255).regex(/^[\x21-\x7e]+$/) }), request.body);
    await provider(() => runpod.verify(apiKey));
    return db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      const [current] = await tx.select().from(connections).where(eq(connections.orgId, actor.orgId)).orderBy(asc(connections.id)).limit(1);
      const activeSessions = current ? await tx.select().from(sessions).where(and(eq(sessions.connectionId, current.id),
        or(inArray(sessions.status, [...active]), eq(sessions.cleanupPending, true)))) : [];
      if (current && activeSessions.length && decryptRunpod(current.encryptedKey, connectionContext(current.userId)) !== apiKey)
        throw new ApiError('CONFLICT', 'Stop active Runpod sessions before replacing this connection.');
      const verifiedAt = new Date();
      const encryptedKey = encryptRunpod(apiKey, connectionContext(current?.userId ?? actor.id));
      const fields = { id: connections.id, verifiedAt: connections.verifiedAt };
      const [connection] = current ? await tx.update(connections).set({ encryptedKey, verifiedAt })
        .where(eq(connections.id, current.id)).returning(fields) :
        await tx.insert(connections).values({ orgId: actor.orgId, userId: actor.id, encryptedKey, verifiedAt }).returning(fields);
      return { connection };
    });
  });

  app.get('/runpod/gpus', async request => {
    const connection = await getConnection((await owner(request)).orgId);
    if (!connection) return { gpus: [] };
    const key = decryptRunpod(connection.encryptedKey, connectionContext(connection.userId));
    return { gpus: await provider(() => runpod.gpus(key)) };
  });

  app.get('/runpod/sessions', async request => {
    const { id: userId } = await owner(request);
    const rows = await db.select().from(sessions).where(eq(sessions.userId, userId))
      .orderBy(sql`(${sessions.status} in ('starting','running','stopping')) desc`, desc(sessions.createdAt)).limit(20);
    return { sessions: rows.map(present) };
  });

  async function start(request: FastifyRequest, reply: FastifyReply, input: unknown) {
    const actor = await owner(request);
    const { id: userId, orgId } = actor;
    requireGpuAccess(actor.role);
    const body = validate(z.object({
      gpuId: z.string().min(1).max(255),
      maxHourlyUsd: z.number().positive().max(999999),
      location: z.string().min(1).max(80).optional(),
      connectionId: z.string().uuid().optional(),
      accessMode: accessMode.optional(),
      maxMinutes: runtimeMinutes.default(defaultRuntimeMinutes),
    }), input);
    const { gpuId, maxHourlyUsd, location, connectionId, accessMode: preferredAccess, maxMinutes } = body;
    const intent = nativeIntent(request, userId, ['runpod', body]);
    const previous = await replay(userId, intent);
    if (previous) return reply.code(202).send(previous);
    const connection = await getConnection(orgId);
    if (!connection) throw new ApiError('CONFLICT', 'Connect Runpod before starting a GPU.');
    if (connectionId && connection.id !== connectionId) throw new ApiError('CONFLICT', 'The Runpod connection changed.');
    const key = decryptRunpod(connection.encryptedKey, connectionContext(connection.userId));
    const gpus = await provider(() => runpod.gpus(key));
    const gpu = gpus.find(gpu => gpu.id === gpuId && gpu.available && gpu.hourlyUsd <= maxHourlyUsd &&
      (!location || gpu.locations.some(item => item.id === location && ['HIGH', 'MEDIUM', 'LOW'].includes(item.availability))));
    if (!gpu) throw new ApiError('CONFLICT', 'This GPU is unavailable at the selected rate. Refresh the catalog.');
    const id = intent.id;
    const password = randomBytes(24).toString('base64url');
    const encryptedJupyterPassword = encryptRunpod(password, passwordContext(id));
    // RFB VNC authentication uses eight password characters.
    const desktopPassword = preferredAccess ? randomBytes(6).toString('base64url') : undefined;
    const encryptedDesktopPassword = desktopPassword ? encryptRunpod(desktopPassword, desktopContext(id)) : undefined;
    const session = await db.transaction(async tx => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, orgId)).for('update');
      const [saved] = await tx.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, userId)));
      if (saved) {
        checkLaunchReplay(saved, intent.hash);
        return { row: saved, created: false };
      }
      await checkMemberBudget(tx, orgId, userId, gpu.hourlyUsd * maxMinutes / 60);
      const [current] = await tx.select().from(connections).where(and(eq(connections.id, connection.id), eq(connections.orgId, orgId)));
      if (current?.encryptedKey !== connection.encryptedKey)
        throw new ApiError('CONFLICT', 'The Runpod connection changed. Try starting again.');
      const [existing] = await tx.select({ id: sessions.id }).from(sessions).where(activeFilter(userId));
      if (existing) throw new ApiError('CONFLICT', 'Stop your active Runpod session first.');
      const createdAt = new Date();
      const [s] = await tx.insert(sessions).values({
        id, orgId, userId, connectionId: connection.id, gpuId, gpuName: gpu.name,
        hourlyUsd: gpu.hourlyUsd.toFixed(6), encryptedJupyterPassword, encryptedDesktopPassword,
        accessMode: preferredAccess, createdAt, expiresAt: nextDeadline(maxMinutes, createdAt), launchHash: intent.hash,
        error: launchPending,
      }).returning();
      return { row: s!, created: true };
    });
    if (!session.created) return reply.code(202).send({ session: present(session.row) });
    try {
      const pod = await runpod.create(key, id, gpuId, password, location, desktopPassword);
      const [saved] = await update(session.row, {
        podId: pod.id, startedAt: validDate(pod.startedAt), hourlyUsd: hourlyRate(pod.cost, session.row.hourlyUsd), error: null,
      });
      if (saved) return reply.code(202).send({ session: present(saved) });
    } catch (error) {
      if (error instanceof HttpError && [400, 401, 403, 404, 422].includes(error.status)) {
        const message = [401, 403].includes(error.status)
          ? 'Runpod denied pod creation. Check the key permissions.'
          : 'Runpod rejected this GPU launch. Check capacity and account settings.';
        const [failed] = await update(session.row, { status: 'failed', error: message });
        if (failed) return reply.code(202).send({ session: present(failed) });
      }
      // An interrupted create can still have allocated a pod. Resolve it by its unique name.
      request.log.warn({ sessionId: id }, 'Runpod launch result was not confirmed');
    }
    const [uncertain] = await update(session.row, { error: launchPending });
    return reply.code(202).send({ session: present(uncertain ?? session.row) });
  }
  app.post('/runpod/sessions', { config: { rateLimit: { max: 10 } } }, (request, reply) => start(request, reply, request.body));

  async function latest(s: Session) {
    const [row] = await db.select().from(sessions).where(eq(sessions.id, s.id));
    return row ?? s;
  }

  async function replay(userId: string, intent: ReturnType<typeof nativeIntent>) {
    if (!intent.hash) return;
    const [s] = await db.select().from(sessions).where(and(eq(sessions.id, intent.id), eq(sessions.userId, userId)));
    if (!s) return;
    checkLaunchReplay(s, intent.hash);
    return { session: present(s) };
  }

  async function observe(s: Session, pod: Awaited<ReturnType<typeof runpod.get>>) {
    if (!pod) {
      const age = Date.now() - s.createdAt.getTime();
      if (s.podId) {
        if (s.status === 'starting' && age < 30_000) return s;
        const [closed] = await update(s, { status: 'stopped', stoppedAt: s.stoppedAt ?? new Date(), error: null });
        return closed ?? latest(s);
      }
      if (age > launchRecoveryMs) {
        const [failed] = await update(s, {
          status: 'failed', error: 'Runpod did not report a pod for this launch. SCOPE continues checking for late allocations.',
        });
        return failed ?? latest(s);
      }
      return s;
    }
    const running = pod.status === 'RUNNING';
    const exited = ['EXITED', 'TERMINATED', 'ERROR', 'STOPPED'].includes(pod.status);
    const status = s.status === 'stopping' ? 'stopping' : running ? 'running' : 'starting';
    const uptime = pod.runtime?.uptime;
    const observedStart = running
      ? new Date(Date.now() - (typeof uptime === 'number' && Number.isFinite(uptime) && uptime > 0 ? uptime * 1000 : 0))
      : null;
    const startedAt = s.startedAt ?? validDate(pod.startedAt) ?? observedStart;
    const stoppedAt = exited ? s.stoppedAt ?? new Date() : null;
    const hourlyUsd = hourlyRate(pod.cost, s.hourlyUsd);
    const error = s.status === 'stopping' ? s.error : exited ? 'The pod exited in Runpod. Stop the session to release any remaining resources.' : null;
    if (s.podId !== pod.id || s.status !== status || s.error !== error || s.hourlyUsd !== hourlyUsd ||
        s.startedAt?.getTime() !== startedAt?.getTime() || s.stoppedAt?.getTime() !== stoppedAt?.getTime()) {
      const [updated] = await update(s, { podId: pod.id, status, startedAt, stoppedAt, hourlyUsd, error });
      return updated ?? latest(s);
    }
    return s;
  }

  async function details(request: FastifyRequest) {
    const { id: userId } = await owner(request);
    let s = await getSession(userId, request);
    if (!isActive(s)) return { session: present(s) };
    let pod: Awaited<ReturnType<typeof runpod.get>>;
    try {
      pod = await runpod.get(await credential(s), s.id, s.podId);
    } catch {
      return { session: present({ ...s, error: s.status === 'stopping' ? stopPending : launchPending }) };
    }
    s = await observe(s, pod);
    if (!pod) return { session: present(s) };
    const direct = pod.ssh?.direct;
    const directCommand = sshCommand(direct);
    const sshAlias = 'scope-' + pod.id;
    return {
      session: present(s),
      access: s.status === 'running' && pod.status === 'RUNNING' ? {
        jupyterUrl: 'https://' + pod.id + '-8888.proxy.runpod.net/lab',
        password: decryptRunpod(s.encryptedJupyterPassword, passwordContext(s.id)),
        sshCommand: directCommand ?? sshCommand(pod.ssh?.proxy),
        ...(direct && directCommand && {
          sshConfig: `Host ${sshAlias}\n  HostName ${direct.host}\n  Port ${direct.port}\n  User ${direct.username}`,
          sshHost: direct.host, sshPort: direct.port, sshUser: direct.username,
          ...localSshTools(sshAlias),
        }),
        ...(s.encryptedDesktopPassword && {
          desktopUrl: 'https://' + pod.id + '-6080.proxy.runpod.net/vnc.html?autoconnect=true',
          desktopPassword: decryptRunpod(s.encryptedDesktopPassword, desktopContext(s.id)),
        }),
        consoleUrl: 'https://console.runpod.io/pods',
      } : null,
    };
  }
  app.get('/runpod/sessions/:id', details);

  async function stopSession(s: Session) {
    if (!isActive(s)) return s;
    if (s.status !== 'stopping') {
      const [stopping] = await update(s, { status: 'stopping', error: stopPending });
      if (!stopping) return latest(s);
      s = stopping;
    }
    const key = await credential(s);
    const pod = await runpod.get(key, s.id, s.podId);
    if (!pod) return observe(s, pod);
    s = await observe(s, pod);
    if (s.status !== 'stopping') return s;
    await runpod.terminate(key, pod.id);
    return observe(s, await runpod.get(key, s.id, pod.id));
  }

  async function stop(request: FastifyRequest) {
    const actor = await owner(request);
    requireGpuAccess(actor.role);
    const { id } = validate(params, request.params);
    const [s] = await db.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.orgId, actor.orgId),
      actor.role === 'owner' || actor.role === 'admin' ? undefined : eq(sessions.userId, actor.id)));
    if (!s) throw missing();
    return { session: present(await provider(() => stopSession(s))) };
  }

  async function extend(request: FastifyRequest) {
    const actor = await owner(request);
    requireGpuAccess(actor.role);
    const { id } = validate(params, request.params);
    const { minutes, expectedExpiresAt } = validate(extensionRequest, request.body);
    return db.transaction(async tx => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, actor.orgId)).for('update');
      const [s] = await tx.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, actor.id))).for('update');
      if (!s) throw missing();
      if (s.status !== 'running' || s.expiresAt <= new Date()) throw new ApiError('CONFLICT', 'Only a running session can be extended.');
      if (s.expiresAt.getTime() !== Date.parse(expectedExpiresAt)) throw new ApiError('CONFLICT', 'The deadline changed. Refresh before extending again.');
      const expiresAt = nextDeadline(minutes, s.expiresAt);
      await checkMemberBudget(tx, s.orgId, s.userId, extensionCostUsd('runpod', s, expiresAt));
      const [extended] = await tx.update(sessions).set({ expiresAt })
        .where(eq(sessions.id, s.id)).returning();
      return { session: present(extended!) };
    });
  }

  async function reconcile(orgId?: string) {
    const rows = await db.select().from(sessions).where(and(inArray(sessions.status, [...active]),
      orgId ? eq(sessions.orgId, orgId) : undefined,
      or(isNull(sessions.checkedAt), lt(sessions.checkedAt, new Date(Date.now() - reconciliationDelay)))))
      .orderBy(sql`${sessions.checkedAt} asc nulls first`).limit(16);
    await Promise.all(rows.map(async s => {
      await db.update(sessions).set({ checkedAt: new Date() }).where(eq(sessions.id, s.id));
      try {
        if (s.status === 'stopping' || s.expiresAt <= new Date() || await monthlyStopRequired(db, s.orgId, s.userId)) {
          await stopSession(s);
        } else {
          await observe(s, await runpod.get(await credential(s), s.id, s.podId));
        }
      } catch {
        const current = await latest(s);
        if (isActive(current)) await update(current, { error: current.status === 'stopping' ? stopPending : launchPending });
      }
    }));
  }
  async function reconcileOrphans(orgId?: string) {
    for (const c of await db.select().from(connections).where(orgId ? eq(connections.orgId, orgId) : undefined)) {
      try {
        const key = decryptRunpod(c.encryptedKey, connectionContext(c.userId));
        const pods = await runpod.inventory(key);
        const ids = [...new Set(pods.flatMap(pod => z.uuid().safeParse(pod.sessionId).success ? [pod.sessionId] : []))];
        const rows = ids.length ? await db.select().from(sessions).where(inArray(sessions.id, ids)) : [];
        const known = new Map(rows.map(row => [row.id, row]));
        const seen = new Set<string>();
        let warning: string | null = null;
        for (const pod of pods) {
          const s = known.get(pod.sessionId);
          if (s && s.connectionId !== c.id) continue;
          if (s) seen.add(s.id);
          if (!s || (s.podId && s.podId !== pod.id)) {
            warning = 'RunPod has an unmatched SCOPE-named Pod. Review your provider console.';
            continue;
          }
          if (isActive(s)) continue;
          await db.update(sessions).set({ cleanupPending: true, podId: pod.id, error: stopPending })
            .where(eq(sessions.id, s.id));
          try {
            if (await runpod.get(key, s.id, pod.id)) await runpod.terminate(key, pod.id);
          } catch { /* Keep the alert until the next inventory confirms removal. */ }
        }
        const pending = await db.select().from(sessions)
          .where(and(eq(sessions.connectionId, c.id), eq(sessions.cleanupPending, true)));
        for (const s of pending.filter(row => !seen.has(row.id))) {
          if (!s.podId || await runpod.get(key, s.id, s.podId)) continue;
          await db.update(sessions).set({ cleanupPending: false, status: 'stopped', stoppedAt: sql`coalesce(stopped_at, now())`, error: null })
            .where(eq(sessions.id, s.id));
        }
        await db.update(connections).set({ safetyWarning: warning }).where(eq(connections.id, c.id));
      } catch {
        await db.update(connections).set({ safetyWarning: 'RunPod inventory could not be checked. Review ongoing charges in your provider console.' })
          .where(eq(connections.id, c.id));
      }
    }
  }
  app.post('/runpod/sessions/:id/stop', { config: { rateLimit: { max: 15 } } }, stop);
  app.post('/runpod/sessions/:id/extend', { config: { rateLimit: { max: 15 } } }, extend);
  return { start, details, stop, extend, replay, reconcile, reconcileOrphans };
}
