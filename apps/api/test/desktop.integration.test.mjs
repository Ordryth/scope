import process from 'node:process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import Fastify from 'fastify';
import { expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  apiKeys,
  cloudConnections,
  createDatabase,
  desktopGateways,
  desktopSessions,
  organizations,
  users,
} from '@scope/db';
import { registerDesktop } from '../dist/routes/desktop/index.js';
import { registerErrors } from '../dist/middleware/error-handler.js';

test.skipIf(!process.env.DATABASE_URL)(
  'private desktop admission, gateway state, access tickets and teardown',
  async () => {
    const db = createDatabase(process.env.DATABASE_URL),
      app = Fastify();
    const [org] = await db.db.insert(organizations).values({ name: 'Desktop integration' }).returning();
    registerErrors(app);
    registerDesktop(app, db.db);
    const member = async (role) => {
      const [user] = await db.db
        .insert(users)
        .values({ orgId: org.id, email: randomUUID() + '@example.org', role })
        .returning();
      const key = 'sk_live_' + randomBytes(32).toString('base64url');
      await db.db
        .insert(apiKeys)
        .values({
          userId: user.id,
          orgId: org.id,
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
          name: 'Desktop AWS',
          provider: 'aws',
          account: 'test',
          region: 'us-east-1',
          status: 'verified',
        })
        .returning();
      const pair = '/connections/' + c.id + '/pair';
      expect((await call(other, 'POST', pair, { origin: 'https://viewer.example.org' })).statusCode).toBe(
        403,
      );
      const gateway = (await call(admin, 'POST', pair, { origin: 'https://viewer.example.org' })).json()
        .token;
      const root = '/gateways/' + c.id,
        instance = randomUUID(),
        offer = {
          gpuType: 'A10G',
          instanceType: 'g5.xlarge',
          cards: 1,
          vramGb: 24,
          diskGb: 100,
          hourlyUsd: 1,
          templates: ['base'],
        };
      const poll = () => call(gateway, 'POST', root + '/poll', { instance, offers: [offer] });
      expect((await poll()).statusCode).toBe(200);
      expect((await call(admin, 'GET', '/offers')).json()[0]).toMatchObject({
        connectionId: c.id,
        hourlyUsd: 1,
      });
      const body = { connectionId: c.id, gpuType: 'a10g', templateId: 'base', maxHourlyUsd: 1 };
      expect((await call(admin, 'POST', '/start', { ...body, maxHourlyUsd: 0.5 })).statusCode).toBe(409);
      const attempts = await Promise.all([
        call(admin, 'POST', '/start', body),
        call(admin, 'POST', '/start', body),
      ]);
      expect(attempts.map((a) => a.statusCode).sort()).toEqual([202, 409]);
      const id = attempts.find((a) => a.statusCode === 202).json().id,
        session = '/sessions/' + id;
      const state = (s) => call(gateway, 'POST', root + session + '/state', { status: s });
      expect((await call(other, 'GET', session)).statusCode).toBe(404);
      expect((await call(other, 'GET', '/sessions')).json()).toEqual([]);
      expect((await state('running')).statusCode).toBe(409);
      for (const s of ['provisioning', 'starting', 'running']) expect((await state(s)).statusCode).toBe(204);
      expect((await call(other, 'POST', session + '/connect')).statusCode).toBe(409);
      const { connectUrl } = (await call(admin, 'POST', session + '/connect')).json();
      const ticket = connectUrl.split('#')[1].split('.')[1];
      const redeem = () => call(gateway, 'POST', root + session + '/redeem', { ticket });
      expect((await redeem()).statusCode).toBe(204);
      expect((await redeem()).statusCode).toBe(403);
      expect((await call(admin, 'POST', session + '/stop')).json().status).toBe('stopping');
      expect((await state('running')).statusCode).toBe(409);
      expect((await state('stopped')).statusCode).toBe(204);
      expect((await call(admin, 'POST', session + '/stop')).json().status).toBe('stopped');
      expect((await poll()).json().sessions).toEqual([]);
      const pending = (await call(admin, 'POST', '/start', body)).json().id;
      expect((await call(admin, 'POST', '/sessions/' + pending + '/stop')).json().status).toBe('stopped');
      expect(
        (await call(gateway, 'POST', root + '/sessions/' + pending + '/state', { status: 'provisioning' }))
          .statusCode,
      ).toBe(409);
    } finally {
      await app.close();
      await db.db.delete(desktopSessions).where(eq(desktopSessions.orgId, org.id));
      if (c) await db.db.delete(desktopGateways).where(eq(desktopGateways.connectionId, c.id));
      await db.db.delete(cloudConnections).where(eq(cloudConnections.orgId, org.id));
      await db.db.delete(apiKeys).where(eq(apiKeys.orgId, org.id));
      await db.db.delete(users).where(eq(users.orgId, org.id));
      await db.db.delete(organizations).where(eq(organizations.id, org.id));
      await db.close();
    }
  },
);
