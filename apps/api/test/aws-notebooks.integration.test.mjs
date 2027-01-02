import { createHash, randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { URL, URLSearchParams } from 'node:url';
import Fastify from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { awsNotebookConnections, awsNotebookSessions, browserSessions, createDatabase, organizations, users } from '@scope/db';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerAwsNotebooks } from '../dist/routes/aws-notebooks.js';

test.skipIf(!process.env.DATABASE_URL)('connect AWS, enforce quota and workspace boundaries, and confirm termination', async () => {
  const database = createDatabase(process.env.DATABASE_URL);
  const db = database.db;
  const app = Fastify();
  const origin = 'https://scope.example.test';
  vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://identity.example.test');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  vi.stubEnv('SCOPE_AWS_NOTEBOOK_PRINCIPAL_ARN', 'arn:aws:iam::111111111111:role/scope-api');
  vi.stubEnv('SCOPE_AWS_NOTEBOOK_TEMPLATE_URL', 'https://scope-templates.s3.us-east-1.amazonaws.com/scope-connect.yaml');
  const memberIds = [];
  const orgIds = [];
  const account = '222222222222';
  const region = 'us-east-1';
  let quota = 0;
  let workstation = false;
  let state = 'pending';
  let stopFailed = true;
  let resources = [];
  const instance = { id: 'i-0123456789abcdef0', launchTime: new Date(Date.now() - 30_000), online: true };
  const service = {
    verify: vi.fn(async c => {
      expect(c.account).toBe(account);
      expect(c.region).toBe(region);
      expect(c.roleArn).toBe('arn:aws:iam::' + account + ':role/scope-customer/scope-nb-' +
        orgIds[0].replaceAll('-', '') + '-' + region);
      return { launchTemplateId: 'lt-0123456789abcdef0', launchTemplateVersion: '2',
        availabilityZone: region + 'a', workstation, deadlineShutdown: true, sshKeyName: workstation ? 'local-test' : null,
        quotas: { g: quota, p: 0 } };
    }),
    catalog: vi.fn(async () => ({
      gpus: [{ id: 'g5.xlarge', name: 'NVIDIA A10G', hourlyUsd: 1.006, available: quota >= 4 }],
      quotas: { g: quota, p: 0 },
    })),
    preflight: vi.fn(async () => ({
      checks: { instanceTypes: 'ok', zoneOfferings: 'ok', quotas: 'ok', pricing: 'ok' },
      quotas: { g: quota, p: 0 }, candidates: [],
    })),
    launch: vi.fn(async () => instance.id),
    observe: vi.fn(async () => ({ ...instance, state })),
    inventory: vi.fn(async () => resources),
    extendDeadline: vi.fn(async () => {}),
    terminate: vi.fn(async () => {
      if (stopFailed) throw Error('AWS disconnected');
      state = 'shutting-down';
    }),
  };
  registerErrors(app);
  registerAwsNotebooks(app, db, service);
  async function createUser() {
    const [org] = await db.insert(organizations).values({ name: 'AWS notebook test' }).returning();
    orgIds.push(org.id);
    const [user] = await db.insert(users).values({ orgId: org.id, email: randomUUID() + '@example.test', role: 'owner' }).returning();
    memberIds.push(user.id);
    const token = randomBytes(24).toString('hex');
    await db.insert(browserSessions).values({
      digest: createHash('sha256').update(token).digest('hex'), userId: user.id,
      expiresAt: new Date(Date.now() + 600_000),
    });
    return '__Host-scope-session=' + token;
  }
  const call = (method, path, cookie, payload, site = origin) => app.inject({
    method, url: '/aws-notebooks' + path, headers: { cookie, origin: site }, payload,
  });
  try {
    const owner = await createUser(), other = await createUser();
    expect((await call('POST', '/setup', owner, { region }, 'https://elsewhere.test')).statusCode).toBe(403);
    const setup = (await call('POST', '/setup', owner, { region })).json();
    const consoleUrl = new URL(setup.consoleUrl);
    expect(consoleUrl.origin).toBe('https://console.aws.amazon.com');
    expect(consoleUrl.searchParams.get('region')).toBe(region);
    expect(consoleUrl.hash.startsWith('#/stacks/quickcreate?')).toBe(true);
    expect(new URLSearchParams(consoleUrl.hash.split('?')[1]).get('param_ScopeExternalId')).toBe('scope-' + orgIds[0]);
    expect((await call('GET', '/gpus', other)).json().gpus).toEqual([]);
    const verified = (await call('POST', '/verify', owner, { region, account })).json();
    expect(verified.quotas).toEqual({ g: 0, p: 0 });
    const preflight = await call('GET', '/preflight', owner);
    expect(preflight.headers['cache-control']).toBe('private, no-store');
    expect(preflight.json()).toMatchObject({ connection: { account, region, availabilityZone: region + 'a', accessModes: ['jupyter'] },
      report: { quotas: { g: 0, p: 0 } } });
    expect((await call('GET', '/preflight', other)).json()).toMatchObject({ connection: null, report: null });
    expect(service.preflight).toHaveBeenCalledTimes(1);
    expect(service.launch).not.toHaveBeenCalled();
    expect((await call('GET', '/gpus', owner)).json().gpus[0].available).toBe(false);
    const start = () => call('POST', '/sessions', owner, { gpuId: 'g5.xlarge', maxHourlyUsd: 1.006 });
    expect((await start()).statusCode).toBe(409);
    const startDesktop = () => call('POST', '/sessions', owner, { gpuId: 'g5.xlarge', maxHourlyUsd: 1.006, accessMode: 'desktop' });
    expect((await startDesktop()).statusCode).toBe(409);
    quota = 4;
    workstation = true;
    expect((await call('POST', '/verify', owner, { region, account })).statusCode).toBe(200);
    const starts = await Promise.all([startDesktop(), startDesktop()]);
    expect(starts.map(item => item.statusCode).sort()).toEqual([202, 409]);
    expect(service.launch).toHaveBeenCalledTimes(1);
    const id = starts.find(item => item.statusCode === 202).json().session.id;
    const path = '/sessions/' + id;
    expect((await call('GET', path, other)).statusCode).toBe(404);
    expect((await call('POST', path + '/stop', other)).statusCode).toBe(404);
    state = 'running';
    const running = (await call('GET', path, owner)).json();
    expect(running.session).toMatchObject({ status: 'running', canStop: true });
    expect(running.access.jupyterUrl).toBe('http://localhost:8888/lab');
    expect(running.access.tunnelCommand).toContain('--target ' + instance.id);
    expect(running.access.desktopUrl).toBe('http://localhost:6080/vnc.html?autoconnect=true');
    expect(running.access.desktopTunnelCommand).toContain('portNumber=6080,localPortNumber=6080');
    expect(running.access.desktopPasswordCommand).toContain('/home/ubuntu/.local/state/scope/desktop-password');
    expect(running.session.accessMode).toBe('desktop');
    expect(running.access.sshConfig).toContain('AWS-StartSSHSession');
    expect(running.access.sshConfig).toContain('IdentityFile ~/.ssh/local-test.pem');
    expect((await call('POST', path + '/stop', owner)).statusCode).toBe(503);
    stopFailed = false;
    const stopping = (await call('POST', path + '/stop', owner)).json().session;
    expect(stopping).toMatchObject({ status: 'stopping', canStop: true });
    state = 'terminated';
    const stopped = (await call('GET', path, owner)).json().session;
    expect(stopped).toMatchObject({ status: 'stopped', canStop: false });
    expect(stopped.estimatedTotalCost).toBeCloseTo(Math.max(60, stopped.runtimeSeconds) * 1.006 / 3600, 6);

    state = 'running';
    const key = randomUUID();
    const launchBody = { gpuId: 'g5.xlarge', maxHourlyUsd: 1.006, maxMinutes: 30 };
    const launch = () => app.inject({ method: 'POST', url: '/aws-notebooks/sessions', payload: launchBody,
      headers: { origin, cookie: owner, 'idempotency-key': key } });
    service.launch.mockRejectedValueOnce(new Error('Lost create response'));
    const uncertain = (await launch()).json().session;
    expect(uncertain.error).toContain('launch result is unconfirmed');
    expect((await launch()).json().session.id).toBe(uncertain.id);
    expect(service.launch).toHaveBeenCalledTimes(2);
    const restarted = Fastify();
    const worker = registerAwsNotebooks(restarted, db, service);
    try {
      await worker.reconcile(orgIds[0]);
      const nextPath = '/sessions/' + uncertain.id;
      const recovered = (await call('GET', nextPath, owner)).json().session;
      expect(recovered.status).toBe('running');
      const extended = (await call('POST', nextPath + '/extend', owner, {
        minutes: 10, expectedExpiresAt: recovered.expiresAt,
      })).json().session;
      expect(Date.parse(extended.expiresAt) - Date.parse(recovered.expiresAt)).toBe(600_000);
      expect(service.extendDeadline).toHaveBeenCalledWith(expect.anything(), instance.id, new Date(extended.expiresAt));
      await db.update(awsNotebookSessions).set({ expiresAt: new Date(Date.now() - 1000), checkedAt: null })
        .where(eq(awsNotebookSessions.id, uncertain.id));
      await worker.reconcile(orgIds[0]);
      const [pending] = await db.select().from(awsNotebookSessions).where(eq(awsNotebookSessions.id, uncertain.id));
      expect(pending.status).toBe('stopping');
      expect(pending.stoppedAt).toBeNull();
      expect(state).toBe('shutting-down');
      state = 'terminated';
      await db.update(awsNotebookSessions).set({ checkedAt: null }).where(eq(awsNotebookSessions.id, uncertain.id));
      await worker.reconcile(orgIds[0]);
      const [completed] = await db.select().from(awsNotebookSessions).where(eq(awsNotebookSessions.id, uncertain.id));
      expect(completed.status).toBe('stopped');
      service.terminate.mockClear();
      resources = [{ id: instance.id, sessionId: uncertain.id, verified: false, terminating: false }];
      await worker.reconcileOrphans(orgIds[0]);
      expect(service.terminate).not.toHaveBeenCalled();
      resources[0].verified = true;
      await worker.reconcileOrphans(orgIds[0]);
      expect(service.terminate).toHaveBeenCalledWith(expect.anything(), instance.id);
      resources = [];
      state = 'terminated';
      await worker.reconcileOrphans(orgIds[0]);
      const [clean] = await db.select().from(awsNotebookSessions).where(eq(awsNotebookSessions.id, uncertain.id));
      expect(clean.cleanupPending).toBe(false);
    } finally {
      await restarted.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await app.close();
    if (memberIds.length) {
      await db.delete(awsNotebookSessions).where(inArray(awsNotebookSessions.userId, memberIds));
      await db.delete(awsNotebookConnections).where(inArray(awsNotebookConnections.userId, memberIds));
      await db.delete(browserSessions).where(inArray(browserSessions.userId, memberIds));
      await db.delete(users).where(inArray(users.id, memberIds));
    }
    if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds));
    await database.close();
  }
});
