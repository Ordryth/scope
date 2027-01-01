import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { URL } from 'node:url';
import Fastify from 'fastify';
import { createDatabase, organizations, users, runpodConnections, runpodSessions, passwordCredentials, browserSessions } from '@scope/db';
import { eq, inArray } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerRunpod } from '../dist/routes/runpod.js';
import { registerIdentity } from '../dist/routes/identity.js';
import { registerSessions } from '../dist/routes/sessions.js';

test.skipIf(!process.env.DATABASE_URL)('a signed-in owner can recover, access and stop a Runpod session', async () => {
  const app = Fastify();
  const database = createDatabase(process.env.DATABASE_URL);
  const db = database.db;
  const origin = 'http://127.0.0.1:5173';
  const emails = [randomUUID() + '@example.org', randomUUID() + '@example.org'];
  const password = 'long workspace password';
  const apiKey = 'rp_' + randomBytes(24).toString('hex');
  vi.stubEnv('SCOPE_OIDC_ISSUER', undefined);
  vi.stubEnv('SCOPE_PASSWORD_AUTH', 'true');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  vi.stubEnv('SCOPE_RUNPOD_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  registerErrors(app);
  registerIdentity(app, db);
  const runpodHandlers = registerRunpod(app, db);
  registerSessions(app, db, { runpod: runpodHandlers });

  let pod;
  let podPassword;
  let creates = 0;
  let failStop = true;
  let workstation = false;
  let desktopPassword;
  vi.stubGlobal('fetch', async (url, init) => {
    const location = new URL(url);
    const path = location.pathname;
    expect(init.headers.Authorization).toBe('Bearer ' + apiKey);
    if (path.endsWith('/catalog/gpus')) {
      expect(location.searchParams.get('minCudaVersion')).toBe('12.4');
      return globalThis.Response.json({ gpus: [
        { id: 'l4', name: 'NVIDIA L4', manufacturer: 'NVIDIA', memory: 24, price: { secure: 0.72 },
          maxCount: { secure: 1 }, dataCenters: [{ id: 'test', availability: 'LOW' }] },
        { id: 'h100', name: 'NVIDIA H100', manufacturer: 'NVIDIA', memory: 80, price: { secure: 2 },
          maxCount: { secure: 0 }, dataCenters: [{ id: 'test', availability: 'NONE' }] },
      ] });
    }
    if (path === '/v2/pods' && init.method === 'POST') {
      creates++;
      const launch = JSON.parse(init.body);
      expect(launch.gpu).toEqual({ id: 'l4', count: 1, minCudaVersion: '12.4' });
      expect(launch.env).not.toHaveProperty('RUNPOD_API_KEY');
      expect(launch.ports).toEqual(workstation ? ['22/tcp', '8888/http', '6080/http'] : ['22/tcp', '8888/http']);
      if (workstation) {
        expect(launch.image).toMatch(/^nvidia\/cuda:/);
        expect(launch.disk).toBe(50);
        expect(launch.startSsh).toBe(true);
        expect(launch.entrypoint).toEqual(['/bin/bash', '-lc']);
        expect(launch.cmd[0]).toContain('PasswordAuthentication=no');
        desktopPassword = launch.env.SCOPE_VNC_PASSWORD;
        expect(desktopPassword).toMatch(/^[a-z0-9_-]{8}$/i);
      }
      podPassword = launch.env.JUPYTER_PASSWORD;
      pod = {
        id: 'abc123', name: launch.name, status: 'RUNNING', cost: 0.75,
        startedAt: new Date(Date.now() - 23000).toISOString(),
        ssh: { direct: { host: '203.0.113.10', port: 2222, username: 'root' }, proxy: null },
      };
      if (workstation) return globalThis.Response.json(pod);
      throw Error('Response lost after allocation');
    }
    if (path === '/v2/pods') return globalThis.Response.json({ pods: pod ? [pod] : [], pagination: { nextCursor: null } });
    if (path === '/v2/pods/abc123' && init.method === 'DELETE') {
      if (failStop) return new globalThis.Response(null, { status: 503 });
      pod = undefined;
      return new globalThis.Response(null, { status: 204 });
    }
    if (path === '/v2/pods/abc123' && pod) return globalThis.Response.json(pod);
    return new globalThis.Response(null, { status: 404 });
  });
  const call = (method, url, cookie, payload, site = origin, key) => app.inject({
    method, url, payload, headers: { origin: site, ...(cookie && { cookie }), ...(key && { 'idempotency-key': key }) },
  });
  const sessionCookie = response => response.headers['set-cookie'].split(';')[0];

  try {
    expect((await call('GET', '/runpod/connection')).statusCode).toBe(401);
    expect((await call('POST', '/auth/signup', null, { email: emails[0], password }, 'https://elsewhere.test')).statusCode).toBe(403);
    const signup = await call('POST', '/auth/signup', null, { email: emails[0], password });
    expect(signup.statusCode).toBe(201);
    expect(signup.headers['set-cookie']).toContain('HttpOnly');
    expect(signup.json()).toEqual({ email: emails[0] });
    const cookie = sessionCookie(signup);
    const other = sessionCookie(await call('POST', '/auth/signup', null, { email: emails[1], password }));
    expect((await call('POST', '/auth/login', null, { email: emails[0], password: password + 'x' })).statusCode).toBe(401);
    expect((await call('POST', '/runpod/connection', cookie, { apiKey }, 'https://elsewhere.test')).statusCode).toBe(403);
    const connected = await call('POST', '/runpod/connection', cookie, { apiKey });
    expect(connected.statusCode).toBe(200);
    expect(connected.body).not.toContain(apiKey);
    const [saved] = await db.select().from(runpodConnections).where(eq(runpodConnections.id, connected.json().connection.id));
    expect(saved.encryptedKey).not.toContain(apiKey);
    expect((await call('GET', '/runpod/connection', other)).json()).toEqual({ connection: null });
    const catalog = (await call('GET', '/runpod/gpus', cookie)).json();
    expect(catalog.gpus.map(gpu => gpu.available)).toEqual([true, false]);
    expect((await call('POST', '/runpod/sessions', cookie, { gpuId: 'l4', maxHourlyUsd: 0.71 })).statusCode).toBe(409);
    const start = () => call('POST', '/runpod/sessions', cookie, { gpuId: 'l4', maxHourlyUsd: 0.72 });
    const launches = await Promise.all([start(), start()]);
    expect(launches.map(result => result.statusCode).sort()).toEqual([202, 409]);
    expect(creates).toBe(1);
    const id = launches.find(result => result.statusCode === 202).json().session.id;
    const path = '/runpod/sessions/' + id;
    expect((await call('GET', path, other)).statusCode).toBe(404);
    expect((await call('POST', path + '/stop', other)).statusCode).toBe(404);
    const details = (await call('GET', path, cookie)).json();
    expect(details.session).toMatchObject({ status: 'running', canStop: true, hourlyUsd: 0.75 });
    expect(details.session.runtimeSeconds).toBeGreaterThanOrEqual(23);
    expect(details.access).toMatchObject({
      jupyterUrl: 'https://abc123-8888.proxy.runpod.net/lab',
      sshCommand: 'ssh -p 2222 root@203.0.113.10', password: podPassword,
    });
    pod.ssh = { direct: null, proxy: { host: 'ssh.runpod.io', port: 22, username: 'abc123-user' } };
    const proxied = (await call('GET', path, cookie)).json();
    expect(proxied.access.sshCommand).toBe('ssh -p 22 abc123-user@ssh.runpod.io');
    const [stored] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, id));
    expect(stored.encryptedJupyterPassword).not.toContain(podPassword);
    expect((await call('POST', path + '/stop', cookie)).statusCode).toBe(503);
    expect((await call('GET', path, cookie)).json().session.status).toBe('stopping');
    failStop = false;
    const stopped = (await call('POST', path + '/stop', cookie)).json().session;
    expect(stopped.status).toBe('stopped');
    expect(stopped.estimatedTotalCost).toBeCloseTo(stopped.runtimeSeconds * 0.75 / 3600, 6);
    expect((await call('POST', path + '/stop', cookie)).json().session).toEqual(stopped);
    expect((await call('GET', path, cookie)).body).not.toContain(podPassword);
    expect((await call('POST', '/auth/logout', cookie)).statusCode).toBe(204);
    expect((await call('GET', path, cookie)).statusCode).toBe(401);
    const login = await call('POST', '/auth/login', null, { email: emails[0].toUpperCase(), password });
    const fresh = sessionCookie(login);
    expect((await call('GET', path, fresh)).statusCode).toBe(200);

    workstation = true;
    const remote = await call('POST', '/runpod/sessions', fresh, { gpuId: 'l4', maxHourlyUsd: 0.72, accessMode: 'desktop' });
    expect(remote.statusCode).toBe(202);
    const remoteId = remote.json().session.id;
    const remotePath = '/sessions/runpod/' + remoteId;
    expect(remote.body).not.toContain(desktopPassword);
    expect((await call('GET', remotePath, other)).statusCode).toBe(404);
    const active = (await call('GET', remotePath, fresh)).json();
    expect(active.session.accessMode).toBe('desktop');
    expect(active.access).toMatchObject({
      desktopUrl: 'https://abc123-6080.proxy.runpod.net/vnc.html?autoconnect=true',
      desktopPassword, sshAlias: 'scope-abc123',
    });
    expect(active.access.desktopUrl).not.toContain(desktopPassword);
    const [savedRemote] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, remoteId));
    expect(savedRemote.encryptedDesktopPassword).not.toContain(desktopPassword);
    expect((await call('POST', remotePath + '/stop', fresh)).json().session.status).toBe('stopped');
    expect((await call('GET', remotePath, fresh)).body).not.toContain(desktopPassword);

    workstation = false;
    const input = { gpuId: 'l4', maxHourlyUsd: 0.72, maxMinutes: 10 };
    const startKey = randomUUID();
    const startOnce = body => call('POST', '/runpod/sessions', fresh, body, origin, startKey);
    const retries = await Promise.all([startOnce(input), startOnce(input)]);
    expect(retries.map(response => response.statusCode)).toEqual([202, 202]);
    const [bounded, replay] = retries.map(response => response.json().session);
    expect(bounded.id).toBe(replay.id);
    expect(creates).toBe(3);
    expect((await startOnce({ ...input, maxMinutes: 11 })).statusCode).toBe(409);
    const restarted = Fastify();
    const worker = registerRunpod(restarted, db);
    try {
      await worker.reconcile(saved.orgId);
      const boundedPath = '/runpod/sessions/' + bounded.id;
      const restored = (await call('GET', boundedPath, fresh)).json().session;
      expect(restored.status).toBe('running');
      const extension = { minutes: 5, expectedExpiresAt: restored.expiresAt };
      const extended = (await call('POST', boundedPath + '/extend', fresh, extension)).json().session;
      expect(Date.parse(extended.expiresAt) - Date.parse(restored.expiresAt)).toBe(5 * 60_000);
      expect((await call('POST', boundedPath + '/extend', fresh, extension)).statusCode).toBe(409);
      expect((await call('POST', '/runpod/connection', fresh, { apiKey })).statusCode).toBe(200);
      await db.update(runpodSessions).set({ expiresAt: new Date(Date.now() - 1000), checkedAt: null })
        .where(eq(runpodSessions.id, bounded.id));
      failStop = true;
      await worker.reconcile(saved.orgId);
      const [pending] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, bounded.id));
      expect(pending.status).toBe('stopping');
      expect(pending.stoppedAt).toBeNull();
      expect(pending.error).toContain('may still be billing');
      failStop = false;
      await db.update(runpodSessions).set({ checkedAt: null }).where(eq(runpodSessions.id, bounded.id));
      await worker.reconcile(saved.orgId);
      const [finished] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, bounded.id));
      expect(finished.status).toBe('stopped');
      expect(pod).toBeUndefined();

      const unmatched = { id: 'abc123', name: 'scope-notebook-' + randomUUID(), status: 'RUNNING' };
      pod = unmatched;
      await worker.reconcileOrphans(saved.orgId);
      expect(pod).toEqual(unmatched);
      const ownPod = { ...unmatched, name: 'scope-notebook-' + bounded.id };
      pod = ownPod;
      await worker.reconcileOrphans(saved.orgId);
      expect(pod).toBeUndefined();
      await worker.reconcileOrphans(saved.orgId);
      const [clean] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, bounded.id));
      expect(clean.cleanupPending).toBe(false);
    } finally {
      await restarted.close();
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const matches = await db.select().from(users).where(inArray(users.email, emails));
    if (matches.length) {
      const ids = matches.map(user => user.id);
      await db.delete(runpodSessions).where(inArray(runpodSessions.userId, ids));
      await db.delete(runpodConnections).where(inArray(runpodConnections.userId, ids));
      await db.delete(browserSessions).where(inArray(browserSessions.userId, ids));
      await db.delete(passwordCredentials).where(inArray(passwordCredentials.userId, ids));
      await db.delete(users).where(inArray(users.id, ids));
      await db.delete(organizations).where(inArray(organizations.id, matches.map(user => user.orgId)));
    }
    await app.close();
    await database.close();
  }
}, 15000);
