import { randomInt } from 'node:crypto';
import process from 'node:process';
import Fastify from 'fastify';
import { Redis } from 'ioredis';
import { afterEach, expect, test, vi } from 'vitest';
import { registerRoutes } from '../dist/routes/index.js';
import { registerErrors } from '../dist/middleware/error-handler.js';

const apps = [];
const redisClients = [];

async function start(trustGateway, redisUrl) {
  vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://issuer.example.test');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', 'https://scope.example.test');
  vi.stubEnv('SCOPE_OIDC_CLIENT_ID', 'test');
  vi.stubEnv('SCOPE_TRUST_GATEWAY_CLIENT_IP', String(trustGateway));
  const app = Fastify();
  apps.push(app);
  registerErrors(app);
  const rateLimitRedis = redisUrl && new Redis(redisUrl);
  if (rateLimitRedis) redisClients.push(rateLimitRedis);
  app.register(async api => registerRoutes(api, { db: {}, queue: {}, rateLimitRedis }), { prefix: '/v1' });
  await app.ready();
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  redisClients.splice(0).forEach(client => client.disconnect());
  vi.unstubAllEnvs();
});

const callback = '/v1/auth/callback';
test('the public API uses the socket address and sends a retry time when the callback limit is reached', async () => {
  const app = await start(false);
  for (let i = 0; i < 30; i++) {
    const res = await app.inject({ url: callback, headers: { 'x-scope-client-ip': '192.0.2.' + i } });
    expect(res.statusCode).toBe(401);
  }
  const limited = await app.inject(callback);
  expect(limited.statusCode).toBe(429);
  expect(limited.json().error.code).toBe('RATE_LIMITED');
  expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  const separate = await app.inject({ url: callback, remoteAddress: '198.51.100.1' });
  expect(separate.statusCode).toBe(401);
});

test.skipIf(!process.env.REDIS_URL)('hosted replicas share a quota and keep different clients independent', async () => {
  const replicas = [await start(true, process.env.REDIS_URL), await start(true, process.env.REDIS_URL)];
  // Give successive test runs distinct IPv6 /64s in the documentation prefix.
  const network = '2001:db8:' + randomInt(65536).toString(16) + ':' + randomInt(65536).toString(16);
  for (let i = 0; i < 30; i++) {
    const res = await replicas[i % 2].inject({ url: callback, headers: { 'x-scope-client-ip': network + '::' + i } });
    expect(res.statusCode).toBe(401);
  }
  expect((await replicas[1].inject({ url: callback, headers: { 'x-scope-client-ip': network + '::a' } })).statusCode).toBe(429);
  expect((await replicas[0].inject({ url: callback, headers: { 'x-scope-client-ip': '192.0.2.' + randomInt(1, 255) } })).statusCode).toBe(401);
});
