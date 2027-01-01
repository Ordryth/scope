import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { and, eq } from 'drizzle-orm';
import { test, expect, vi } from 'vitest';
import { createDatabase, organizations, users, cloudConnections, desktopSessions } from '@scope/db';
import { pollDesktops } from '../dist/services/desktop-lifecycle.js';
import { AwsProvider } from '../dist/services/aws-provider.js';

test.skipIf(!process.env.DATABASE_URL)(
  'durable Batch desktop dispatch, cancellation and confirmed teardown',
  async () => {
    const database = createDatabase(process.env.DATABASE_URL),
      db = database.db;
    const [org] = await db.insert(organizations).values({ name: 'Batch desktop integration' }).returning();
    try {
      const [user] = await db
        .insert(users)
        .values({ orgId: org.id, email: randomUUID() + '@example.org' })
        .returning();
      const [c] = await db
        .insert(cloudConnections)
        .values({
          orgId: org.id,
          name: 'Batch pool',
          provider: 'aws',
          region: 'us-east-1',
          account: '123456789012',
          roleArn: 'arn:aws:iam::123456789012:role/scope-customer/test',
          status: 'verified',
        })
        .returning();
      const pool = {
        gpu: 'a10g',
        cards: 1,
        vram: 24,
        hourlyMicros: 1000000,
        queue: 'queue',
        definition: 'definition',
        dispatch: 'workflow',
      };
      const config = {
        region: c.region,
        bucket: 'bucket',
        registry: 'registry',
        logGroup: 'logs',
        callbackQueue: 'https://scope.example.test/queue',
        callbackEndpoint: 'https://scope.example.test/callback',
        pools: [pool],
      };
      const [s] = await db
        .insert(desktopSessions)
        .values({
          orgId: org.id,
          userId: user.id,
          connectionId: c.id,
          provider: 'aws',
          region: c.region,
          templateId: 'base',
          gpuType: pool.gpu,
          instanceType: 'g5.xlarge',
          cards: 1,
          hourlyUsd: '1',
          idleMinutes: 5,
          expiresAt: new Date(Date.now() + 3600000),
          plan: {
            image: 'registry.example.org/test@sha256:' + 'f'.repeat(64),
            token: randomBytes(32).toString('base64url'),
            origin: 'https://scope.example.test',
            aws: { ...pool, config },
          },
        })
        .returning();
      const jobId = randomUUID(),
        submit = vi.spyOn(AwsProvider.prototype, 'submit').mockResolvedValue({ id: jobId });
      const status = vi
        .spyOn(AwsProvider.prototype, 'status')
        .mockResolvedValue({
          jobName: 'scope-' + s.id,
          jobQueue: pool.queue,
          status: 'RUNNING',
          startedAt: Date.now(),
        });
      const cancel = vi.spyOn(AwsProvider.prototype, 'cancel').mockResolvedValue();
      const where = and(eq(desktopSessions.orgId, org.id), eq(desktopSessions.id, s.id));
      const tick = async () => {
        await db.update(desktopSessions).set({ nextPollAt: new Date() }).where(where);
        const errors = [];
        await pollDesktops(db, (e) => errors.push(e));
        expect(errors).toEqual([]);
        return (await db.select().from(desktopSessions).where(where))[0];
      };
      expect((await tick()).status).toBe('provisioning');
      expect((await tick()).remoteId).toBe(jobId);
      expect(submit).toHaveBeenCalledOnce();
      expect((await tick()).status).toBe('starting');
      await db.update(desktopSessions).set({ status: 'stopping' }).where(where);
      expect((await tick()).status).toBe('stopping');
      expect(cancel).toHaveBeenCalledWith(jobId);
      status.mockResolvedValue({
        jobName: 'scope-' + s.id,
        jobQueue: pool.queue,
        status: 'FAILED',
        stoppedAt: Date.now(),
      });
      expect(await tick()).toMatchObject({ status: 'stopped', plan: null, workerDigest: null });
    } finally {
      vi.restoreAllMocks();
      await db.delete(desktopSessions).where(eq(desktopSessions.orgId, org.id));
      await db.delete(cloudConnections).where(eq(cloudConnections.orgId, org.id));
      await db.delete(users).where(eq(users.orgId, org.id));
      await db.delete(organizations).where(eq(organizations.id, org.id));
      await database.close();
    }
  },
);
