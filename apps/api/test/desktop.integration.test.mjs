import { URL } from 'node:url';
import process from 'node:process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { apiKeys, cloudConnections, createDatabase, desktopSessions, organizations, users } from '@scope/db';
import { registerDesktop } from '../dist/routes/desktop/index.js';
import { registerErrors } from '../dist/middleware/error-handler.js';

test.skipIf(!process.env.DATABASE_URL)(
  'private desktop admission, direct provisioning, access tickets and teardown',
  async () => {
    const db = createDatabase(process.env.DATABASE_URL),
      app = Fastify();
    const [org] = await db.db.insert(organizations).values({ name: 'Desktop integration' }).returning();
    registerErrors(app);
    vi.stubEnv('SCOPE_PUBLIC_ORIGIN', 'https://scope.example.test');
    vi.stubEnv('SCOPE_DESKTOP_TURN_URL', 'turn:turn.example.test:3478');
    vi.stubEnv('SCOPE_DESKTOP_TURN_SECRET', randomBytes(32).toString('hex'));
    vi.stubEnv('SCOPE_DESKTOP_IMAGES', '{}');
    registerDesktop(app, db.db);
    const member = async (role) => {
      const [user] = await db.db
        .insert(users)
        .values({ orgId: org.id, email: randomUUID() + '@example.org', role })
        .returning();
      const key = 'sk_live_' + randomBytes(32).toString('base64url');
      await db.db.insert(apiKeys).values({
        userId: user.id,
        orgId: org.id,
        keyPrefix: key.slice(0, 10),
        keyHash: createHash('sha256').update(key).digest('hex'),
        scopes: role === 'owner' ? ['*'] : ['desktop:read', 'desktop:write'],
      });
      return key;
    };
    const call = (key, method, url, payload) =>
      app.inject({ method, url: '/desktop' + url, headers: { authorization: 'Bearer ' + key }, payload });
    let c;
    try {
      const admin = await member('owner'),
        other = await member('member');
      [c] = await db.db
        .insert(cloudConnections)
        .values({
          orgId: org.id,
          name: 'Desktop pool',
          provider: 'gcp',
          testedAt: new Date(),
          runnerProfile: {
            provider: 'gcp',
            region: 'us-east-1',
            gpu: 'l4',
            instanceType: 'g2-standard-4',
            cards: 1,
            vram: 24,
            hourlyMicros: 1000000,
            trustedImages: ['example.test/smoke@sha256:' + 'a'.repeat(64)],
            desktop: { images: { base: 'example.test/desktop@sha256:' + 'b'.repeat(64) }, diskGb: 100 },
          },
          account: 'test',
          region: 'us-east-1',
          status: 'verified',
        })
        .returning();
      const catalog = (await call(admin, 'GET', '/gpus')).json();
      expect(catalog.gpus[0]).toMatchObject({
        connectionId: c.id,
        hourlyUsd: 1,
        gpuType: 'l4',
        templates: ['base'],
      });
      expect(JSON.stringify(catalog)).not.toContain('sha256');
      const body = { connectionId: c.id, gpuType: 'l4', templateId: 'base', maxHourlyUsd: 1 };
      expect((await call(admin, 'POST', '/start', { ...body, maxHourlyUsd: 0.5 })).statusCode).toBe(409);
      const attempts = await Promise.all([
        call(admin, 'POST', '/start', body),
        call(admin, 'POST', '/start', body),
      ]);
      expect(attempts.map((a) => a.statusCode).sort()).toEqual([202, 409]);
      const id = attempts.find((a) => a.statusCode === 202).json().id,
        session = '/sessions/' + id;
      const [row] = await db.db.select().from(desktopSessions).where(eq(desktopSessions.id, id));
      expect((await call(other, 'GET', session)).statusCode).toBe(404);
      expect((await call(other, 'GET', '/sessions')).json()).toEqual([]);
      expect((await call(row.plan.token, 'POST', session + '/signal', {})).statusCode).toBe(403);
      const { updateRunnerDesktop } = await import('../dist/services/desktop-runner.js');
      expect(await updateRunnerDesktop(db.db, c, id, { state: 'claim' })).toEqual({ claimed: true });
      expect(await updateRunnerDesktop(db.db, c, id, { state: 'claim' })).toEqual({ claimed: false });
      expect((await call(row.plan.token, 'POST', session + '/signal', {})).statusCode).toBe(200);
      expect((await call(other, 'POST', session + '/connect')).statusCode).toBe(409);
      const ticket = new URL((await call(admin, 'POST', session + '/connect')).json().connectUrl).hash.slice(
        1,
      );
      const redeem = () => call('', 'POST', session + '/redeem', { ticket });
      const { viewer } = (await redeem()).json();
      expect((await redeem()).statusCode).toBe(403);
      const offer = { id: randomUUID(), sdp: 'test-offer' };
      expect((await call(viewer, 'POST', session + '/offer', offer)).statusCode).toBe(204);
      expect((await call(row.plan.token, 'POST', session + '/signal', {})).json().offer).toEqual(offer);
      await call(row.plan.token, 'POST', session + '/signal', { answer: { ...offer, sdp: 'test-answer' } });
      expect((await call(viewer, 'GET', session + '/answer')).json().answer).toBe('test-answer');
      expect((await call(admin, 'POST', session + '/stop')).json().status).toBe('stopping');
      expect((await call(viewer, 'GET', session + '/answer')).statusCode).toBe(403);
      await updateRunnerDesktop(db.db, c, id, { state: 'stopped' });
      expect((await call(admin, 'GET', session)).json().status).toBe('stopped');
      const pending = (await call(admin, 'POST', '/start', body)).json().id;
      expect((await call(admin, 'POST', '/sessions/' + pending + '/stop')).json().status).toBe('stopped');
    } finally {
      vi.unstubAllEnvs();
      await app.close();
      await db.db.delete(desktopSessions).where(eq(desktopSessions.orgId, org.id));
      await db.db.delete(cloudConnections).where(eq(cloudConnections.orgId, org.id));
      await db.db.delete(apiKeys).where(eq(apiKeys.orgId, org.id));
      await db.db.delete(users).where(eq(users.orgId, org.id));
      await db.db.delete(organizations).where(eq(organizations.id, org.id));
      await db.close();
    }
  },
);
