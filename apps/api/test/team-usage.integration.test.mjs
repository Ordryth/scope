import { createHash, randomUUID } from 'node:crypto';
import process from 'node:process';
import { awsNotebookConnections, awsNotebookSessions, browserSessions, cloudConnections, createDatabase,
  desktopSessions, organizations, runpodConnections, runpodSessions, sshWorkstations, users } from '@scope/db';
import { eq, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerAwsNotebooks } from '../dist/routes/aws-notebooks.js';
import { registerRunpod } from '../dist/routes/runpod.js';
import { monthlyStopRequired } from '../dist/services/native-session-safety.js';
import { checkMemberBudget, teamUsage } from '../dist/services/team-usage.js';

describe.skipIf(!process.env.DATABASE_URL)('monthly session commitments', () => {
  let database;
  beforeAll(() => { database = createDatabase(process.env.DATABASE_URL); });
  afterAll(() => database.close());

  const at = seconds => sql`now() + make_interval(secs => ${seconds})`;
  async function withMember(check) {
    const rollback = new Error('roll back fixtures');
    try {
      await database.db.transaction(async tx => {
        // Freeze now() away from month rollover. The clock and fixtures roll back together.
        const clock = sql.identifier('clock_' + randomUUID());
        await tx.execute(sql`create schema ${clock}`);
        await tx.execute(sql`create function ${clock}.now() returns timestamptz language sql stable
          as $$select timestamptz '2025-05-15 12:00:00+00'$$`);
        await tx.execute(sql`set local search_path = ${clock}, pg_catalog, public`);
        const [{ id: orgId }] = await tx.insert(organizations).values({ name: 'Session budget', monthlyLimitAction: 'stop' }).returning();
        const [{ id: userId }] = await tx.insert(users).values({
          orgId, email: randomUUID() + '@example.test', monthlyLimitCents: 10,
        }).returning();
        const member = { orgId, userId };
        const usage = () => teamUsage(tx, orgId, userId);
        async function aws(values) {
          const [{ id: connectionId }] = await tx.insert(awsNotebookConnections).values({ ...member,
            account: '111111111111', region: 'us-east-1', roleArn: 'fixture', externalId: 'fixture',
            launchTemplateId: 'lt-fixture', launchTemplateVersion: '1', availabilityZone: 'us-east-1a' }).returning();
          const [session] = await tx.insert(awsNotebookSessions).values({ ...member, connectionId, region: 'us-east-1',
            gpuName: 'A10G', instanceType: 'g5.xlarge', instanceId: 'i-fixture', hourlyUsd: '3.60',
            status: 'running', createdAt: at(-10), startedAt: at(-10), expiresAt: at(50), ...values }).returning();
          return session;
        }
        async function runpod(values) {
          const [{ id: connectionId }] = await tx.insert(runpodConnections).values({ ...member, encryptedKey: 'fixture' }).returning();
          const [session] = await tx.insert(runpodSessions).values({ ...member, connectionId, gpuId: 'l4', gpuName: 'L4',
            encryptedJupyterPassword: 'fixture', status: 'running', ...values }).returning();
          return session;
        }
        await check({ tx, member, usage, aws, runpod });
        throw rollback;
      });
    } catch (error) { if (error !== rollback) throw error; }
  }

  test('the AWS minimum covers a one-minute session without blocking affordable work', () =>
    withMember(async ({ tx, member: { orgId, userId }, usage, aws }) => {
      expect(await usage()).toEqual([]);
      await aws();
      expect(await usage()).toEqual([{ userId, provider: 'aws', spentUsd: 0.06, reservedUsd: 0 }]);
      await expect(checkMemberBudget(tx, orgId, userId, 0.03)).resolves.toBe(true);
      await expect(checkMemberBudget(tx, orgId, userId, 0.05)).rejects.toThrow(/monthly spending limit/);
    }));

  test.each([
    [0, 0.06, 0.06], [1, 0.06, 0.06], [10, 0.06, 0.06], [30, 0.06, 0.06],
    [59, 0.06, 0.06], [60, 0.06, 0.06], [61, 0.061, 0.059], [90, 0.09, 0.03], [120, 0.12, 0],
  ])('a two-minute AWS session stays committed at $0.12 at second %i', (elapsed, spentUsd, reservedUsd) =>
    withMember(async ({ aws, usage }) => {
      await aws({ createdAt: at(-elapsed), startedAt: at(-elapsed), expiresAt: at(120 - elapsed) });
      expect(await usage()).toMatchObject([{ spentUsd, reservedUsd }]);
    }));

  test.each([
    ['starting', null, null, 0, 0.06],
    ['starting', -10, null, 0.06, 0],
    ['stopping', -10, null, 0.06, 0],
    ['stopped', -10, 0, 0.06, 0],
    ['failed', null, null, 0, 0],
  ])('AWS %s with start offset %s preserves billing and holds', (status, start, stop, spentUsd, reservedUsd) =>
    withMember(async ({ aws, usage }) => {
      await aws({ status, startedAt: start === null ? null : at(start), stoppedAt: stop === null ? null : at(stop) });
      expect(await usage()).toMatchObject([{ spentUsd, reservedUsd }]);
    }));

  test('expired AWS sessions accrue spend until termination without a negative hold', () =>
    withMember(async ({ aws, usage, tx, member }) => {
      await aws({ status: 'stopping', createdAt: at(-125), startedAt: at(-125), expiresAt: at(-5) });
      expect(await usage()).toMatchObject([{ spentUsd: 0.125, reservedUsd: 0 }]);
      expect(await monthlyStopRequired(tx, member.orgId, member.userId)).toBe(true);
    }));

  test('only the part of a stopped AWS minimum in the current UTC month is spent', () =>
    withMember(async ({ tx, aws, usage }) => {
      await tx.execute(sql`set local time zone 'America/Los_Angeles'`);
      const month = sql`date_trunc('month', now(), 'UTC')`;
      const start = sql`${month} - interval '40 seconds'`;
      await aws({ status: 'stopped', createdAt: start, startedAt: start,
        stoppedAt: sql`${month} - interval '30 seconds'`, expiresAt: sql`${month} + interval '20 seconds'` });
      expect(await usage()).toMatchObject([{ spentUsd: 0.02, reservedUsd: 0 }]);
    }));

  test('a simultaneous RunPod session reserves only time beyond its one-second minimum', () =>
    withMember(async ({ tx, member, usage, aws, runpod }) => {
      await aws({ expiresAt: at(110) });
      await runpod({ hourlyUsd: '0.765432', createdAt: at(-0.25), startedAt: at(-0.25), expiresAt: at(59.75) });
      const rows = await usage();
      expect(rows).toContainEqual({ userId: member.userId, provider: 'runpod', spentUsd: 0.00021262, reservedUsd: 0.01254458 });
      await expect(checkMemberBudget(tx, member.orgId, member.userId)).rejects.toThrow(/monthly spending limit/);
      expect(await monthlyStopRequired(tx, member.orgId, member.userId)).toBe(false);
    }));

  test('desktop and SSH reservations have no billing minimum', () =>
    withMember(async ({ tx, member, usage }) => {
      const [{ id: connectionId }] = await tx.insert(cloudConnections).values({
        orgId: member.orgId, name: 'fixture', region: 'test', account: 'test' }).returning();
      const base = { ...member, connectionId, region: 'test', instanceType: 'test', gpuType: 'l4', cards: 1,
        hourlyUsd: '3.60', createdAt: at(-30), expiresAt: at(30) };
      await tx.insert(desktopSessions).values({ ...base, provider: 'aws', templateId: 'base', idleMinutes: 10 });
      await tx.insert(sshWorkstations).values({ ...base, provider: 'gcp', publicKey: 'fixture', status: 'running', startedAt: at(-10) });
      expect(await usage()).toEqual(expect.arrayContaining([
        { userId: member.userId, provider: 'aws', spentUsd: 0, reservedUsd: 0.03 },
        { userId: member.userId, provider: 'gcp', spentUsd: 0.01, reservedUsd: 0.03 },
      ]));
    }));

  test.each([
    ['aws-notebooks', 10, 50, '3.60', 12, 0.06, 0.06],
    ['aws-notebooks', 10, 30, '3.60', 10, 0.06, 0.04],
    ['runpod', 0.25, 0.25, '72', 121, 0.02, 1.19],
  ])('%s at %s seconds with %s remaining checks only the additional cost of extending',
    (route, elapsed, remaining, hourlyUsd, limit, spentUsd, reservedUsd) =>
    withMember(async ({ tx, member, aws, runpod, usage }) => {
      const start = route === 'runpod' ? runpod : aws;
      const session = await start({ hourlyUsd, createdAt: at(remaining - 60), startedAt: at(-elapsed), expiresAt: at(remaining) });
      const app = Fastify();
      const origin = 'https://scope.example.test';
      const token = randomUUID();
      await tx.insert(browserSessions).values({ userId: member.userId, digest: createHash('sha256').update(token).digest('hex'),
        expiresAt: at(600) });
      vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
      vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://identity.example.test');
      vi.useFakeTimers({ toFake: ['Date'], now: session.startedAt.getTime() + elapsed * 1000 });
      registerErrors(app);
      registerAwsNotebooks(app, tx, {});
      registerRunpod(app, tx);
      const extend = () => app.inject({ method: 'POST', url: '/' + route + '/sessions/' + session.id + '/extend',
        headers: { origin, cookie: '__Host-scope-session=' + token },
        payload: { minutes: 1, expectedExpiresAt: session.expiresAt.toISOString() } });
      try {
        await tx.update(users).set({ monthlyLimitCents: limit - 1 }).where(eq(users.id, member.userId));
        expect((await extend()).json().error.message).toMatch(/monthly spending limit/);
        await tx.update(users).set({ monthlyLimitCents: limit }).where(eq(users.id, member.userId));
        expect((await extend()).statusCode).toBe(200);
        expect(await usage()).toMatchObject([{ spentUsd, reservedUsd }]);
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        await app.close();
      }
    }));
});
