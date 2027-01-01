import { and, asc, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { cloudConnections, desktopSessions as sessions, type Database } from '@scope/db';
import { active } from '@scope/desktop';
import { AwsProvider } from './aws-provider.js';
import { awsCredentials } from './connections.js';
import { launchPlan } from './desktop-cloud.js';

type Session = typeof sessions.$inferSelect;
export function desktopEnvironment(s: Session) {
  const p = launchPlan.parse(s.plan);
  return {
    SCOPE_DESKTOP_SIGNAL: new URL('/v1/desktop/sessions/' + s.id + '/signal', p.origin).href,
    SCOPE_DESKTOP_TOKEN: p.token,
    SCOPE_EXPIRES_AT: String(Math.floor(s.expiresAt.getTime() / 1000)),
    SCOPE_IDLE_MINUTES: String(s.idleMinutes),
  };
}
export function batchDesktop(s: Session) {
  const p = launchPlan.parse(s.plan),
    pool = p.aws!;
  const env = {
    ...desktopEnvironment(s),
    SCOPE_DESKTOP_IMAGE: p.image,
    SCOPE_GPU_TYPE: s.gpuType,
    SCOPE_GPU_COUNT: String(s.cards),
    SCOPE_REGISTRY: pool.config.registry,
  };
  return {
    jobId: s.id,
    dispatchArn: pool.dispatch,
    request: {
      JobName: 'scope-' + s.id,
      JobQueue: pool.queue,
      JobDefinition: pool.definition,
      ShareIdentifier: s.orgId.replaceAll('-', ''),
      Tags: { ScopeQueue: pool.queue },
      RetryStrategy: { Attempts: 1 },
      Timeout: {
        AttemptDurationSeconds: Math.max(
          60,
          Math.ceil((s.expiresAt.getTime() - s.createdAt.getTime()) / 1000),
        ),
      },
      ContainerOverrides: {
        Environment: Object.entries(env).map(([Name, Value]) => ({ Name, Value })),
        ResourceRequirements: [{ Type: 'GPU', Value: String(s.cards) }],
      },
    },
  };
}
export const terminalFields = {
  plan: null,
  negotiation: null,
  viewerDigest: null,
  workerDigest: null,
  ticketDigest: null,
  ticketExpiresAt: null,
  nextPollAt: null,
};
export async function pollDesktops(db: Database, report: (error: unknown) => void) {
  await db
    .update(sessions)
    .set({
      status: 'stopping',
      error: 'The provider did not start the desktop within 20 minutes.',
      nextPollAt: new Date(),
    })
    .where(
      and(
        inArray(sessions.status, ['provisioning', 'starting']),
        sql`${sessions.createdAt} < now() - interval '20 minutes'`,
      ),
    );
  await db
    .update(sessions)
    .set({
      status: sql`case when ${sessions.status}='pending' then 'stopped' else 'stopping' end`,
      plan: sql`case when ${sessions.status}='pending' then null else ${sessions.plan} end`,
      workerDigest: sql`case when ${sessions.status}='pending' then null else ${sessions.workerDigest} end`,
      stoppedAt: sql`case when ${sessions.status}='pending' then now() else null end`,
      nextPollAt: new Date(),
      viewerDigest: null,
      ticketDigest: null,
    })
    .where(
      and(
        inArray(sessions.status, ['pending', 'provisioning', 'starting', 'running']),
        or(
          lte(sessions.expiresAt, new Date()),
          sql`exists(select 1 from cloud_connections c where c.id=${sessions.connectionId} and (c.removed_at is not null or (c.provider='aws' and c.status <> 'verified')))`,
        ),
      ),
    );
  const due = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.provider, 'aws'),
        inArray(sessions.status, active),
        lte(sessions.nextPollAt, new Date()),
      ),
    )
    .orderBy(asc(sessions.nextPollAt))
    .limit(16);
  for (const { id } of due) {
    try {
      await db.transaction(async (tx) => {
        const [s] = await tx
          .select()
          .from(sessions)
          .where(
            and(eq(sessions.id, id), inArray(sessions.status, active), lte(sessions.nextPollAt, new Date())),
          )
          .for('update', { skipLocked: true });
        if (!s) return;
        const update = (fields: Partial<typeof sessions.$inferInsert>) =>
          tx
            .update(sessions)
            .set({ nextPollAt: new Date(Date.now() + 5000), ...fields })
            .where(eq(sessions.id, id));
        if (s.status === 'pending') {
          await update({ status: 'provisioning', dispatchedAt: new Date() });
          return;
        }
        const [c] = await tx
          .select()
          .from(cloudConnections)
          .where(and(eq(cloudConnections.id, s.connectionId), eq(cloudConnections.orgId, s.orgId)));
        const plan = launchPlan.parse(s.plan);
        const aws = new AwsProvider(plan.aws!.config, undefined, awsCredentials(c!));
        try {
          if (!s.remoteId) {
            const run = batchDesktop(s);
            const result = s.status === 'stopping' ? await aws.lookupDispatch(run) : await aws.submit(run);
            if (result === null) {
              if (s.dispatchedAt && Date.now() - s.dispatchedAt.getTime() < 120000) await update({});
              else
                await update({
                  ...terminalFields,
                  status: s.error ? 'failed' : 'stopped',
                  stoppedAt: new Date(),
                });
              return;
            }
            if (result && 'error' in result)
              await update({
                ...terminalFields,
                stoppedAt: new Date(),
                status: 'failed',
                error:
                  'AWS Batch rejected the desktop submission. Check the connected queue and worker definition.',
              });
            else await update({ remoteId: result?.id });
            return;
          }
          const job = await aws.status(s.remoteId);
          if (job.jobName !== 'scope-' + s.id || job.jobQueue !== plan.aws!.queue)
            throw Error('Unexpected Batch desktop identity.');
          if (job.status === 'FAILED' || job.status === 'SUCCEEDED') {
            const failed = !!s.error || (job.status === 'FAILED' && s.status !== 'stopping');
            await update({
              ...terminalFields,
              status: failed ? 'failed' : 'stopped',
              stoppedAt: new Date(job.stoppedAt ?? Date.now()),
              startedAt: job.startedAt ? new Date(job.startedAt) : s.startedAt,
              error: failed
                ? (s.error ?? job.statusReason ?? 'Desktop worker exited before completion.').slice(0, 300)
                : null,
            });
          } else if (s.status === 'stopping') {
            await aws.cancel(s.remoteId);
            await update({});
          } else
            await update({
              ...(job.startedAt && { startedAt: new Date(job.startedAt) }),
              ...(s.status === 'provisioning' && job.status === 'RUNNING' && { status: 'starting' }),
            });
        } finally {
          aws.close();
        }
      });
    } catch (e) {
      report(e);
      await db
        .update(sessions)
        .set({ nextPollAt: new Date(Date.now() + 30000) })
        .where(and(eq(sessions.id, id), inArray(sessions.status, active)));
    }
  }
}
