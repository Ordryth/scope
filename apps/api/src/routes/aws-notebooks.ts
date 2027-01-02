import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { awsNotebookConnections as connections, awsNotebookSessions as sessions, organizations, type Database } from '@scope/db';
import { totals } from '@scope/desktop';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { awsNotebookRegions, awsNotebooks, notebookInstance, notebookOperator } from '../services/aws-notebooks.js';
import { externalId } from '../services/connections.js';
import { sessionUser } from './identity.js';
import { accessMode, awsAccess, awsAccessModes } from '../services/remote-access.js';
import { lockWorkspaceAdmin, requireGpuAccess, requireWorkspaceAdmin } from '../middleware/auth.js';
import { checkMemberBudget, extensionCostUsd, minimumSeconds } from '../services/team-usage.js';
import { checkLaunchReplay, defaultRuntimeMinutes, extensionRequest, launchPending, monthlyStopRequired, nativeIntent, nextDeadline,
  reconciliationDelay, runtimeMinutes, stopPending } from '../services/native-session-safety.js';

type Session = typeof sessions.$inferSelect;
const region = z.enum(awsNotebookRegions);
const idParams = z.object({ id: z.string().uuid() });
const active = ['starting', 'running', 'stopping'] as const;
const billingMinimumSeconds = minimumSeconds.aws;
const isActive = (s: Session) => active.some(status => status === s.status);
const activeFilter = (userId: string) => and(eq(sessions.userId, userId), inArray(sessions.status, [...active]));
const missing = () => new ApiError('NOT_FOUND', 'AWS notebook session not found.');
const connectionRequired = () => new ApiError('CONFLICT', 'Verify your AWS account before starting a notebook.');
const rejected = new Set(['InsufficientInstanceCapacity', 'InstanceLimitExceeded', 'VcpuLimitExceeded',
  'UnauthorizedOperation', 'InvalidAMIID.NotFound', 'InvalidParameterValue', 'Unsupported', 'UnsupportedOperation']);

function present(s: Session) {
  const cost = totals(s.startedAt, s.stoppedAt, s.hourlyUsd);
  const hourlyUsd = Number(s.hourlyUsd);
  const billableSeconds = s.startedAt ? Math.max(billingMinimumSeconds, cost.runtimeSeconds) : 0;
  const estimatedTotalCost = Number((billableSeconds * hourlyUsd / 3600).toFixed(6));
  return {
    id: s.id, gpuId: s.instanceType, gpuName: s.gpuName, region: s.region, hourlyUsd, accessMode: s.accessMode,
    status: s.status, error: s.error, startedAt: s.startedAt, stoppedAt: s.stoppedAt,
    canStop: isActive(s), runtimeSeconds: cost.runtimeSeconds, billingMinimumSeconds, expiresAt: s.expiresAt,
    estimatedTotalCost,
    savingsUsd: Number(Math.max(0, Math.ceil(billableSeconds / 3600) * hourlyUsd - estimatedTotalCost).toFixed(6)),
  };
}

function stackName(org: string) {
  return 'scope-nb-' + org.replaceAll('-', '');
}

function stackSetup(orgId: string, selectedRegion: string) {
  const principalArn = notebookOperator();
  if (!principalArn) throw new ApiError('SERVICE_UNAVAILABLE', 'AWS notebooks require a configured SCOPE IAM principal.');
  const stack = stackName(orgId);
  const workspaceId = externalId(orgId);
  const consoleUrl = new URL('https://console.aws.amazon.com/cloudformation/home');
  consoleUrl.searchParams.set('region', selectedRegion);
  const configuredTemplate = z.url({ protocol: /^https$/ }).safeParse(process.env.SCOPE_AWS_NOTEBOOK_TEMPLATE_URL);
  const params = new URLSearchParams({
    stackName: stack, param_ScopePrincipalArn: principalArn, param_ScopeExternalId: workspaceId,
  });
  if (configuredTemplate.success) params.set('templateURL', configuredTemplate.data);
  consoleUrl.hash = configuredTemplate.success ? '/stacks/quickcreate?' + params : '/stacks/create';
  return { stackName: stack, principalArn, externalId: workspaceId, consoleUrl: consoleUrl.href,
    prefilled: configuredTemplate.success };
}

async function aws<T>(action: () => Promise<T>, message: string) {
  try {
    return await action();
  } catch {
    throw new ApiError('SERVICE_UNAVAILABLE', message);
  }
}

export function registerAwsNotebooks(app: FastifyInstance, db: Database, service = awsNotebooks) {
  async function owner(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to manage AWS notebooks.');
    return user;
  }
  async function getConnection(orgId: string, connectionId?: string) {
    const [result] = await db.select().from(connections).where(and(eq(connections.orgId, orgId),
      connectionId ? eq(connections.id, connectionId) : undefined)).orderBy(asc(connections.id)).limit(1);
    return result;
  }
  async function getSetup(orgId: string, selectedRegion: string) {
    const current = await getConnection(orgId);
    const id = current && current.externalId === externalId(current.userId) ? current.userId : orgId;
    return stackSetup(id, selectedRegion);
  }
  async function getSession(userId: string, request: FastifyRequest) {
    const { id } = validate(idParams, request.params);
    const [result] = await db.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, userId)));
    if (!result) throw missing();
    return result;
  }
  function update(s: Session, changes: Partial<Session>) {
    return db.update(sessions).set(changes).where(and(
      eq(sessions.id, s.id), eq(sessions.status, s.status),
      eq(sessions.expiresAt, s.expiresAt),
      s.instanceId ? eq(sessions.instanceId, s.instanceId) : isNull(sessions.instanceId),
      s.startedAt ? eq(sessions.startedAt, s.startedAt) : isNull(sessions.startedAt),
      s.stoppedAt ? eq(sessions.stoppedAt, s.stoppedAt) : isNull(sessions.stoppedAt),
    )).returning();
  }

  app.get('/aws-notebooks/connection', async request => {
    const user = await owner(request);
    const c = await getConnection(user.orgId);
    return { enabled: !!notebookOperator(), regions: awsNotebookRegions, connection: c ? {
      id: c.id, account: c.account, region: c.region, verifiedAt: c.verifiedAt, accessModes: awsAccessModes(c),
      deadlineShutdown: c.deadlineShutdown, safetyWarning: c.safetyWarning,
    } : null };
  });

  app.post('/aws-notebooks/setup', { config: { rateLimit: { max: 20 } } }, async request => {
    const user = await owner(request);
    requireWorkspaceAdmin(user.role);
    const body = validate(z.object({ region }), request.body);
    return getSetup(user.orgId, body.region);
  });

  app.post('/aws-notebooks/verify', { config: { rateLimit: { max: 10 } } }, async request => {
    const user = await owner(request);
    requireWorkspaceAdmin(user.role);
    const body = validate(z.object({ region, account: z.string().trim().regex(/^\d{12}$/) }), request.body);
    const setup = await getSetup(user.orgId, body.region);
    const trust = {
      ...body, externalId: setup.externalId,
      roleArn: `arn:aws:iam::${body.account}:role/scope-customer/${setup.stackName}-${body.region}`,
    };
    const { quotas, ...verified } = await aws(() => service.verify(trust),
      'AWS could not verify this connection. Check that the stack is complete in the selected account and region.');
    return db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, user.orgId, user.id);
      const [current] = await tx.select().from(connections).where(eq(connections.orgId, user.orgId)).orderBy(asc(connections.id)).limit(1);
      const [running] = current ? await tx.select({ id: sessions.id }).from(sessions)
        .where(and(eq(sessions.connectionId, current.id), or(inArray(sessions.status, [...active]), eq(sessions.cleanupPending, true)))) : [];
      if (running) throw new ApiError('CONFLICT', 'Stop active AWS sessions before replacing this connection.');
      const values = { ...trust, ...verified, verifiedAt: new Date() };
      const fields = { id: connections.id, account: connections.account, region: connections.region };
      const [c] = current ? await tx.update(connections).set(values).where(eq(connections.id, current.id)).returning(fields) :
        await tx.insert(connections).values({ ...values, orgId: user.orgId, userId: user.id }).returning(fields);
      return { connection: c, quotas };
    });
  });

  app.get('/aws-notebooks/gpus', async request => {
    const user = await owner(request);
    const c = await getConnection(user.orgId);
    if (!c) return { gpus: [], quotas: null };
    return aws(() => service.catalog(c), 'AWS could not return GPU prices or quotas. Check the role permissions and retry.');
  });

  app.get('/aws-notebooks/preflight', { config: { rateLimit: { max: 15 } } }, async (request, reply) => {
    const user = await owner(request);
    const c = await getConnection(user.orgId);
    reply.header('Cache-Control', 'private, no-store');
    if (!c) return { enabled: !!notebookOperator(), connection: null, report: null };
    const { account, region, availabilityZone } = c;
    return { enabled: !!notebookOperator(), connection: { account, region, availabilityZone, accessModes: awsAccessModes(c) },
      report: await service.preflight(c) };
  });

  app.get('/aws-notebooks/sessions', async request => {
    const user = await owner(request);
    const rows = await db.select().from(sessions).where(eq(sessions.userId, user.id))
      .orderBy(desc(sessions.createdAt)).limit(20);
    return { sessions: rows.map(present) };
  });

  async function start(request: FastifyRequest, reply: FastifyReply, input: unknown) {
    const user = await owner(request);
    requireGpuAccess(user.role);
    const body = validate(z.object({
      gpuId: notebookInstance, maxHourlyUsd: z.number().positive().max(999999),
      connectionId: z.string().uuid().optional(), region: region.optional(),
      accessMode: accessMode.optional(),
      maxMinutes: runtimeMinutes.default(defaultRuntimeMinutes),
    }), input);
    const { gpuId, maxHourlyUsd, connectionId, region: quotedRegion, accessMode: preferredAccess, maxMinutes } = body;
    const intent = nativeIntent(request, user.id, ['aws', body]);
    const previous = await replay(user.id, intent);
    if (previous) return reply.code(202).send(previous);
    const c = await getConnection(user.orgId);
    if (!c) throw connectionRequired();
    if ((connectionId && c.id !== connectionId) || (quotedRegion && c.region !== quotedRegion))
      throw new ApiError('CONFLICT', 'The AWS connection changed.');
    if (preferredAccess && !awsAccessModes(c).includes(preferredAccess))
      throw new ApiError('CONFLICT', 'Update and reverify the CloudFormation stack to use this access method.');
    const { gpus } = await aws(() => service.catalog(c, gpuId), 'AWS pricing or quota could not be checked. Try again.');
    const gpu = gpus.find(item => item.id === gpuId && item.available && item.hourlyUsd <= maxHourlyUsd);
    if (!gpu) throw new ApiError('CONFLICT', 'This GPU is unavailable at the selected rate. Refresh the catalog.');
    const session = await db.transaction(async tx => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, user.orgId)).for('update');
      const [saved] = await tx.select().from(sessions).where(and(eq(sessions.id, intent.id), eq(sessions.userId, user.id)));
      if (saved) {
        checkLaunchReplay(saved, intent.hash);
        return { row: saved, created: false };
      }
      await checkMemberBudget(tx, user.orgId, user.id, gpu.hourlyUsd * maxMinutes / 60);
      const [current] = await tx.select().from(connections).where(and(eq(connections.id, c.id), eq(connections.orgId, user.orgId)));
      if (current?.verifiedAt.getTime() !== c.verifiedAt.getTime())
        throw new ApiError('CONFLICT', 'The AWS connection changed. Try starting again.');
      const [running] = await tx.select({ id: sessions.id }).from(sessions).where(activeFilter(user.id));
      if (running) throw new ApiError('CONFLICT', 'Stop your active AWS notebook first.');
      const createdAt = new Date();
      const [s] = await tx.insert(sessions).values({
        id: intent.id, orgId: user.orgId, userId: user.id, connectionId: c.id, region: c.region, instanceType: gpuId,
        gpuName: gpu.name, hourlyUsd: gpu.hourlyUsd.toFixed(6),
        accessMode: preferredAccess, workstation: c.workstation, sshKeyName: c.sshKeyName,
        createdAt, expiresAt: nextDeadline(maxMinutes, createdAt), launchHash: intent.hash, error: launchPending,
      }).returning();
      return { row: s!, created: true };
    });
    if (!session.created) return reply.code(202).send({ session: present(session.row) });
    try {
      const instanceId = await service.launch(c, session.row.id, gpuId, session.row.expiresAt);
      if (instanceId) {
        const [saved] = await update(session.row, { instanceId, error: null });
        if (saved) return reply.code(202).send({ session: present(saved) });
      }
    } catch (error) {
      if (error instanceof Error && rejected.has(error.name)) {
        const [failed] = await update(session.row, { status: 'failed',
          error: 'AWS rejected this launch. Check EC2 capacity, vCPU quota, and the CloudFormation stack.' });
        if (failed) return reply.code(202).send({ session: present(failed) });
      }
      request.log.warn({ sessionId: session.row.id }, 'AWS notebook launch result was not confirmed');
    }
    const [uncertain] = await update(session.row, { error: launchPending });
    return reply.code(202).send({ session: present(uncertain ?? session.row) });
  }
  app.post('/aws-notebooks/sessions', { config: { rateLimit: { max: 10 } } }, (request, reply) => start(request, reply, request.body));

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

  async function connection(s: Session) {
    const c = await getConnection(s.orgId, s.connectionId);
    if (!c || c.id !== s.connectionId) throw connectionRequired();
    return c;
  }

  async function observe(s: Session, instance: Awaited<ReturnType<typeof service.observe>>) {
    if (!instance) {
      if (Date.now() - s.createdAt.getTime() < 5 * 60_000) return s;
      const [finished] = await update(s, s.instanceId ? { status: 'stopped', stoppedAt: s.stoppedAt ?? new Date(), error: null } : {
        status: 'failed', error: 'AWS did not report an instance. SCOPE continues checking for late allocations.',
      });
      return finished ?? latest(s);
    }
    const stopped = instance.state === 'terminated';
    const ending = instance.state === 'shutting-down' || instance.state === 'stopped' || instance.state === 'stopping';
    const status = stopped ? 'stopped' : ending || s.status === 'stopping' ? 'stopping' :
      instance.state === 'running' && instance.online ? 'running' : 'starting';
    const startedAt = s.startedAt ?? instance.launchTime ?? (instance.state === 'running' ? new Date() : null);
    const stoppedAt = stopped ? s.stoppedAt ?? new Date() : s.stoppedAt;
    const error = status === 'stopping' ? stopPending : null;
    if (s.instanceId !== instance.id || s.status !== status || s.error !== error ||
        s.startedAt?.getTime() !== startedAt?.getTime() || s.stoppedAt?.getTime() !== stoppedAt?.getTime()) {
      const [saved] = await update(s, { instanceId: instance.id, status, startedAt, stoppedAt, error });
      return saved ?? latest(s);
    }
    return s;
  }

  async function details(request: FastifyRequest) {
    const user = await owner(request);
    const s = await getSession(user.id, request);
    if (!isActive(s)) return { session: present(s) };
    const c = await connection(s);
    let instance: Awaited<ReturnType<typeof service.observe>>;
    try {
      instance = await service.observe(c, s.id, s.instanceId);
    } catch {
      return { session: present({ ...s, error: s.status === 'stopping' ? stopPending : launchPending }) };
    }
    const current = await observe(s, instance);
    const access = current.status === 'running' && instance?.online
      ? awsAccess(c.region, instance.id, current.workstation, current.sshKeyName) : null;
    return { session: present(current), access };
  }
  app.get('/aws-notebooks/sessions/:id', details);

  async function stopSession(s: Session) {
    if (!isActive(s)) return s;
    if (s.status !== 'stopping') {
      const [stopping] = await update(s, { status: 'stopping', error: stopPending });
      if (!stopping) return latest(s);
      s = stopping;
    }
    const c = await connection(s);
    const instance = await service.observe(c, s.id, s.instanceId, false);
    const current = await observe(s, instance);
    if (instance && current.status === 'stopping' && instance.state !== 'shutting-down')
      await service.terminate(c, instance.id);
    return current;
  }

  async function stop(request: FastifyRequest) {
    const user = await owner(request);
    requireGpuAccess(user.role);
    const { id } = validate(idParams, request.params);
    const [s] = await db.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.orgId, user.orgId),
      user.role === 'owner' || user.role === 'admin' ? undefined : eq(sessions.userId, user.id)));
    if (!s) throw missing();
    return { session: present(await aws(() => stopSession(s), stopPending)) };
  }

  async function extend(request: FastifyRequest) {
    const user = await owner(request);
    requireGpuAccess(user.role);
    const { id } = validate(idParams, request.params);
    const { minutes, expectedExpiresAt } = validate(extensionRequest, request.body);
    return db.transaction(async tx => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, user.orgId)).for('update');
      const [s] = await tx.select().from(sessions).where(and(eq(sessions.id, id), eq(sessions.userId, user.id))).for('update');
      if (!s) throw missing();
      if (s.status !== 'running' || !s.instanceId || s.expiresAt <= new Date())
        throw new ApiError('CONFLICT', 'Only a running session can be extended.');
      if (s.expiresAt.getTime() !== Date.parse(expectedExpiresAt)) throw new ApiError('CONFLICT', 'The deadline changed. Refresh before extending again.');
      const expiresAt = nextDeadline(minutes, s.expiresAt);
      await checkMemberBudget(tx, s.orgId, s.userId, extensionCostUsd('aws', s, expiresAt));
      const c = await connection(s);
      if (c.deadlineShutdown) await aws(() => service.extendDeadline(c, s.instanceId!, expiresAt),
        'AWS could not update its shutdown deadline. Retry before the session expires.');
      const [extended] = await tx.update(sessions).set({ expiresAt }).where(eq(sessions.id, id)).returning();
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
          const c = await connection(s);
          const instance = await service.observe(c, s.id, s.instanceId);
          const age = Date.now() - s.createdAt.getTime();
          if (instance || s.instanceId || age >= 5 * 60_000) {
            await observe(s, instance);
          } else if (age >= 30_000) {
            const instanceId = await service.launch(c, s.id, notebookInstance.parse(s.instanceType), s.expiresAt);
            if (instanceId) await update(s, { instanceId });
          }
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
        const instances = await service.inventory(c);
        const ids = [...new Set(instances.flatMap(item => z.uuid().safeParse(item.sessionId).success ? [item.sessionId] : []))];
        const rows = ids.length ? await db.select().from(sessions).where(and(eq(sessions.connectionId, c.id), inArray(sessions.id, ids))) : [];
        const known = new Map(rows.map(row => [row.id, row]));
        const seen = new Set<string>();
        let warning: string | null = null;
        for (const instance of instances) {
          const s = known.get(instance.sessionId);
          if (s) seen.add(s.id);
          if (!instance.verified || !s || (s.instanceId && s.instanceId !== instance.id)) {
            warning = 'AWS has an unmatched SCOPE-tagged instance. Review your EC2 console.';
            continue;
          }
          if (isActive(s)) continue;
          await db.update(sessions).set({ cleanupPending: true, instanceId: instance.id, error: stopPending })
            .where(eq(sessions.id, s.id));
          try {
            if (!instance.terminating) await service.terminate(c, instance.id);
          } catch { /* Retry until provider inventory confirms termination. */ }
        }
        const pending = await db.select().from(sessions)
          .where(and(eq(sessions.connectionId, c.id), eq(sessions.cleanupPending, true)));
        for (const s of pending.filter(row => !seen.has(row.id))) {
          if (!s.instanceId) continue;
          const instance = await service.observe(c, s.id, s.instanceId, false);
          if (instance && instance.state !== 'terminated') continue;
          await db.update(sessions).set({ cleanupPending: false, status: 'stopped', stoppedAt: sql`coalesce(stopped_at, now())`, error: null })
            .where(eq(sessions.id, s.id));
        }
        await db.update(connections).set({ safetyWarning: warning }).where(eq(connections.id, c.id));
      } catch {
        await db.update(connections).set({ safetyWarning: 'AWS inventory could not be checked. Review ongoing charges in your EC2 console.' })
          .where(eq(connections.id, c.id));
      }
    }
  }
  app.post('/aws-notebooks/sessions/:id/stop', { config: { rateLimit: { max: 15 } } }, stop);
  app.post('/aws-notebooks/sessions/:id/extend', { config: { rateLimit: { max: 15 } } }, extend);
  return { start, details, stop, extend, replay, reconcile, reconcileOrphans };
}
