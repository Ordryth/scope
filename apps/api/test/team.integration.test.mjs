import { randomBytes, randomUUID } from 'node:crypto';
import process from 'node:process';
import { URL } from 'node:url';
import { createDatabase, awsNotebookConnections, awsNotebookSessions, browserSessions, deployments, jobs, organizations, passwordCredentials,
  runpodConnections, runpodSessions, usageRecords, users, workspaceInvites } from '@scope/db';
import { eq, inArray, sql } from 'drizzle-orm';
import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { registerErrors } from '../dist/middleware/error-handler.js';
import { registerAwsNotebooks } from '../dist/routes/aws-notebooks.js';
import { registerIdentity } from '../dist/routes/identity.js';
import { registerJobs } from '../dist/routes/jobs.js';
import { registerRunpod } from '../dist/routes/runpod.js';
import { registerTeam } from '../dist/routes/team.js';

test.skipIf(!process.env.DATABASE_URL)('teams share a provider and enforce each membership and budget', async () => {
  const app = Fastify();
  const database = createDatabase(process.env.DATABASE_URL);
  const { db } = database;
  const origin = 'http://127.0.0.1:5173';
  const apiKey = 'rp_' + randomBytes(24).toString('hex');
  const emails = Array.from({ length: 3 }, () => randomUUID() + '@example.org');
  vi.stubEnv('SCOPE_OIDC_ISSUER', undefined);
  vi.stubEnv('SCOPE_PASSWORD_AUTH', 'true');
  vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
  vi.stubEnv('SCOPE_RUNPOD_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('RESEND_API_KEY', undefined);
  registerErrors(app);
  registerIdentity(app, db);
  registerJobs(app, db, {});
  registerTeam(app, db);
  const runpodWorker = registerRunpod(app, db);
  let awsState = 'running';
  registerAwsNotebooks(app, db, {
    catalog: async () => ({ gpus: [{ id: 'g5.xlarge', name: 'A10G', hourlyUsd: 0.72, available: true }] }),
    launch: async () => 'i-123',
    observe: async () => ({ id: 'i-123', state: awsState, online: true }),
    terminate: async () => { awsState = 'terminated'; },
  });

  const pod = {
    id: 'testpod', status: 'RUNNING', cost: 0.72, startedAt: new Date().toISOString(),
  };
  let podPresent = false;
  const createPod = vi.fn(init => {
    pod.name = JSON.parse(init.body).name;
    pod.startedAt = new Date().toISOString();
    podPresent = true;
    return globalThis.Response.json(pod);
  });
  const sendEmail = vi.fn(() => globalThis.Response.json({ id: 'test-email' }));
  vi.stubGlobal('fetch', async (url, init) => {
    if (url === 'https://api.resend.com/emails') return sendEmail(init);
    expect(init.headers.Authorization).toBe('Bearer ' + apiKey);
    const { pathname } = new URL(url);
    if (pathname.endsWith('/catalog/gpus')) return globalThis.Response.json({ gpus: [
      { id: 'l4', name: 'NVIDIA L4', manufacturer: 'NVIDIA', memory: 24, price: { secure: 0.72 },
        maxCount: { secure: 1 }, dataCenters: [{ id: 'test', availability: 'LOW' }] },
    ] });
    if (pathname === '/v2/pods' && init.method === 'POST') return createPod(init);
    if (pathname === '/v2/pods') return globalThis.Response.json({ pods: [], pagination: { nextCursor: null } });
    if (pathname === '/v2/pods/testpod' && init.method === 'DELETE') {
      podPresent = false;
      return new globalThis.Response(null, { status: 204 });
    }
    if (pathname === '/v2/pods/testpod' && podPresent) return globalThis.Response.json(pod);
    return new globalThis.Response(null, { status: 404 });
  });

  const call = (method, url, cookie, payload, workspace) => app.inject({
    method, url, payload, headers: { origin, ...(cookie && { cookie }), ...(workspace && { 'x-scope-workspace': workspace }) },
  });
  async function signUp(email) {
    const response = await call('POST', '/auth/signup', null, { email, password: 'long workspace password' });
    expect(response.statusCode).toBe(201);
    return response.headers['set-cookie'].split(';')[0];
  }
  async function invite(owner, email, role, monthlyLimitCents = null, emailed = false) {
    const response = await call('POST', '/team/invites', owner, { email, role, monthlyLimitCents });
    expect(response.statusCode).toBe(201);
    expect(response.json().emailed).toBe(emailed);
    return new URL(response.json().inviteUrl).hash.slice(1);
  }
  async function overview(cookie) {
    const response = await call('GET', '/team', cookie);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }
  let teamId;
  try {
    const owner = await signUp(emails[0]);
    const member = await signUp(emails[1]);
    const observer = await signUp(emails[2]);
    const personalId = (await overview(owner)).workspace.id;
    const workspace = await call('POST', '/team/workspaces', owner, { name: 'GPU research team' });
    expect(workspace.statusCode).toBe(201);
    teamId = workspace.json().workspace.id;
    expect((await call('POST', '/team/invites', owner, {}, 'org_' + personalId)).statusCode).toBe(409);
    expect((await call('POST', '/runpod/connection', owner, { apiKey })).statusCode).toBe(200);
    expect((await call('GET', '/runpod/connection', member)).json().connection).toBeNull();
    const token = await invite(owner, emails[1], 'member', 0);
    expect((await call('POST', '/team/accept', observer, { token })).statusCode).toBe(403);
    expect((await call('POST', '/team/accept', member, { token })).statusCode).toBe(200);
    expect((await call('POST', '/team/accept', member, { token })).statusCode).toBe(404);
    const own = await overview(member);
    expect(own.members.map(row => row.email)).toEqual([emails[1]]);
    const memberId = own.members[0].id;
    const start = (cookie) => call('POST', '/runpod/sessions', cookie, { gpuId: 'l4', maxHourlyUsd: 0.72, maxMinutes: 1 });
    expect((await call('POST', '/runpod/connection', member, { apiKey })).statusCode).toBe(403);
    expect((await call('GET', '/runpod/gpus', member)).json().gpus).toHaveLength(1);
    expect((await start(member)).json().error.message).toMatch(/monthly spending limit/);
    expect(createPod).not.toHaveBeenCalled();
    const memberPath = '/team/members/' + memberId;
    expect((await call('PATCH', memberPath, owner, { monthlyLimitCents: 2 })).statusCode).toBe(200);
    const started = await start(member);
    expect(started.statusCode).toBe(202);
    expect(createPod).toHaveBeenCalledOnce();
    const id = started.json().session.id;
    const sessionPath = '/runpod/sessions/' + id;
    const active = await call('GET', sessionPath, member);
    expect(active.json().session.status).toBe('running');
    expect((await call('POST', sessionPath + '/extend', member, {
      minutes: 1, expectedExpiresAt: active.json().session.expiresAt,
    })).statusCode).toBe(409);
    expect((await call('PATCH', '/team/monthly-limit-action', member, { action: 'stop' })).statusCode).toBe(403);
    expect((await call('DELETE', memberPath, owner)).statusCode).toBe(409);
    expect((await call('DELETE', '/team/workspace', owner)).statusCode).toBe(409);
    expect((await call('POST', sessionPath + '/stop', owner)).statusCode).toBe(200);
    const monthStart = sql`date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'`;
    await db.update(runpodSessions).set({ startedAt: monthStart, stoppedAt: sql`(${monthStart}) + interval '5 minutes'` })
      .where(eq(runpodSessions.id, id));
    expect((await start(member)).json().error.message).toMatch(/monthly spending limit/);
    expect((await overview(member)).alerts).toEqual([{ email: emails[1], threshold: 100, spentUsd: 0.06 }]);
    expect((await overview(owner)).usage).toEqual([{ userId: memberId, provider: 'runpod', spentUsd: 0.06, reservedUsd: 0 }]);
    const ownerId = (await overview(owner)).members.find(row => row.role === 'owner').id;
    const [deployment] = await db.insert(deployments).values({
      orgId: teamId, name: 'Team GPU job', slug: 'team-gpu-job', containerImage: 'example/fixture',
    }).returning();
    const [ownerJob, memberJob] = await db.insert(jobs).values([ownerId, memberId].map(userId => ({
      orgId: teamId, userId, deploymentId: deployment.id, status: 'completed',
    }))).returning();
    await db.insert(usageRecords).values({ orgId: teamId, jobId: ownerJob.id, provider: 'aws', cloudCostUsd: '1.25' });
    const ownerJobPath = '/jobs/job_' + ownerJob.id;
    expect((await call('GET', ownerJobPath, owner)).statusCode).toBe(200);
    expect((await call('GET', ownerJobPath, member)).statusCode).toBe(404);
    expect((await call('POST', ownerJobPath + '/cancel', member)).statusCode).toBe(404);
    expect((await call('GET', '/jobs?order=recent', member)).json().data.map(job => job.id))
      .toEqual(['job_' + memberJob.id]);
    expect((await overview(owner)).usage).toContainEqual({ userId: ownerId, provider: 'aws', spentUsd: 1.25, reservedUsd: 0 });
    expect((await overview(member)).usage.map(row => row.provider)).toEqual(['runpod']);

    await db.insert(awsNotebookConnections).values({ orgId: teamId, userId: ownerId,
      account: '111111111111', region: 'us-east-1', roleArn: 'fixture', externalId: 'fixture',
      launchTemplateId: 'lt-fixture', launchTemplateVersion: '1', availabilityZone: 'us-east-1a' });
    expect((await call('PATCH', memberPath, owner, { monthlyLimitCents: 7 })).statusCode).toBe(200);
    expect((await overview(member)).alerts[0].threshold).toBe(80);
    expect((await call('PATCH', memberPath, owner, { monthlyLimitCents: 8 })).statusCode).toBe(200);
    expect((await overview(member)).alerts[0].threshold).toBe(50);
    const parallel = await Promise.all([start(member), call('POST', '/aws-notebooks/sessions', member,
      { gpuId: 'g5.xlarge', maxHourlyUsd: 0.72, maxMinutes: 1 })]);
    expect(parallel.map(result => result.statusCode).sort()).toEqual([202, 409]);
    expect(parallel.find(result => result.statusCode === 409).json().error.message).toMatch(/monthly spending limit/);
    const [podLaunch, awsLaunch] = parallel;
    const target = podLaunch.statusCode === 202 ? '/runpod/sessions/' + podLaunch.json().session.id :
      '/aws-notebooks/sessions/' + awsLaunch.json().session.id;
    expect((await call('POST', target + '/stop', owner)).statusCode).toBe(200);
    expect((await call('GET', target, member)).json().session.status).toBe('stopped');
    expect((await call('PATCH', '/team/monthly-limit-action', owner, { action: 'stop' })).statusCode).toBe(200);
    expect((await overview(member)).workspace.monthlyLimitAction).toBe('stop');
    expect((await call('PATCH', memberPath, owner, { monthlyLimitCents: 200 })).statusCode).toBe(200);
    const policySession = (await start(member)).json().session;
    await db.update(runpodSessions).set({ hourlyUsd: '3600', startedAt: new Date(Date.now() - 3000) })
      .where(eq(runpodSessions.id, policySession.id));
    await runpodWorker.reconcile(teamId);
    const [ended] = await db.select().from(runpodSessions).where(eq(runpodSessions.id, policySession.id));
    expect(ended.status).toBe('stopped');

    const cancelled = await invite(owner, emails[2], 'admin');
    const [pending] = (await overview(owner)).invites;
    expect((await call('DELETE', '/team/invites/' + pending.id, owner)).statusCode).toBe(204);
    expect((await call('POST', '/team/accept', observer, { token: cancelled })).statusCode).toBe(404);
    vi.stubEnv('RESEND_API_KEY', 'test-resend-key');
    vi.stubEnv('SCOPE_INVITE_FROM', 'teams@example.org');
    const viewer = await invite(owner, emails[2], 'viewer', null, true);
    expect(sendEmail).toHaveBeenCalledOnce();
    const sent = JSON.parse(sendEmail.mock.calls[0][0].body);
    expect(sent).toMatchObject({ from: 'teams@example.org', to: [emails[2]] });
    expect(sent.text).toContain(origin + '/join#' + viewer);
    expect((await call('POST', '/team/accept', observer, { token: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/runpod/gpus', observer)).statusCode).toBe(200);
    expect((await start(observer)).statusCode).toBe(403);
    expect((await overview(observer)).usage).toEqual([]);
    const observerId = (await overview(observer)).members[0].id;
    expect((await call('PATCH', '/team/members/' + observerId, owner, { role: 'admin' })).statusCode).toBe(200);
    expect((await call('DELETE', '/team/members/' + ownerId, observer)).statusCode).toBe(403);
    expect((await call('DELETE', memberPath, observer)).statusCode).toBe(200);
    expect((await call('GET', '/team', member)).statusCode).toBe(401);
    expect((await call('DELETE', '/team/workspace', owner)).statusCode).toBe(200);
    expect((await overview(owner)).workspace.id).toBe(personalId);
    expect((await call('GET', '/team', observer)).statusCode).toBe(401);
    expect((await call('POST', '/team/switch', owner, { id: teamId })).statusCode).toBe(404);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const members = await db.select().from(users).where(inArray(users.email, emails));
    if (members.length) {
      const ids = members.map(row => row.id);
      const orgIds = [...new Set(members.map(row => row.orgId))];
      if (teamId) {
        await db.delete(workspaceInvites).where(eq(workspaceInvites.orgId, teamId));
        await db.delete(usageRecords).where(eq(usageRecords.orgId, teamId));
        await db.delete(jobs).where(eq(jobs.orgId, teamId));
        await db.delete(deployments).where(eq(deployments.orgId, teamId));
        await db.delete(awsNotebookSessions).where(eq(awsNotebookSessions.orgId, teamId));
        await db.delete(awsNotebookConnections).where(eq(awsNotebookConnections.orgId, teamId));
      }
      await db.delete(runpodSessions).where(inArray(runpodSessions.userId, ids));
      await db.delete(runpodConnections).where(inArray(runpodConnections.userId, ids));
      await db.delete(browserSessions).where(inArray(browserSessions.userId, ids));
      await db.delete(passwordCredentials).where(inArray(passwordCredentials.userId, ids));
      await db.delete(users).where(inArray(users.id, ids));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }
    await app.close();
    await database.close();
  }
}, 15000);
