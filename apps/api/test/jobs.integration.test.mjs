import { randomBytes, createHash } from 'node:crypto';
import process from 'node:process';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { apiKeys, createDatabase, deployments, finishJob, jobs, organizations, queueOutbox, startJob, usageRecords, users } from '@scope/db';
import { createJobQueue } from '@scope/queue';
import { buildServer } from '../dist/server.js';
import { jobService, reconcileJobs } from '../dist/services/job.service.js';

describe.skipIf(!process.env.DATABASE_URL || !process.env.REDIS_URL)('PostgreSQL and BullMQ job API', () => {
  let database, db, queue, app, orgId, otherOrg, token, outsider, limited, expired;
  const orgs = [];

  async function issue(org, scopes, expiresAt) {
    const raw = 'sk_test_' + randomBytes(24).toString('hex');
    await db.insert(apiKeys).values({ orgId: org, scopes, expiresAt, keyPrefix: raw.slice(0, 10), keyHash: createHash('sha256').update(raw).digest('hex') });
    return raw;
  }
  beforeAll(async () => {
    database = createDatabase(process.env.DATABASE_URL);
    db = database.db;
    queue = createJobQueue(process.env.REDIS_URL);
    await queue.waitUntilReady();
    app = buildServer(async () => {}, { db, queue });
    const rows = await db.insert(organizations).values([{ name: 'API integration' }, { name: 'Other tenant' }]).returning();
    orgs.push(...rows.map(r => r.id));
    [orgId, otherOrg] = orgs;
    token = await issue(orgId, ['*']);
    outsider = await issue(otherOrg, ['*']);
    limited = await issue(orgId, ['jobs:read']);
    expired = await issue(orgId, ['*'], new Date(0));
  });
  afterAll(async () => {
    if (app) await app.close();
    try {
      if (orgs.length) {
        const rows = await db.select({ id: jobs.id }).from(jobs).where(inArray(jobs.orgId, orgs));
        for (const row of rows) await queue.remove('job_' + row.id);
        await db.transaction(async tx => {
          if (rows.length) await tx.delete(queueOutbox).where(inArray(queueOutbox.jobId, rows.map(r => r.id)));
          for (const table of [usageRecords, jobs, deployments, apiKeys, users]) await tx.delete(table).where(inArray(table.orgId, orgs));
          await tx.delete(organizations).where(inArray(organizations.id, orgs));
        });
      }
    } finally { await queue?.close(); await database?.close(); }
  });

  function request(method, url, payload, key = token) {
    return app.inject({ method, url: '/v1' + url, payload, headers: key ? { authorization: 'Bearer ' + key } : {} });
  }

  test('whoami identifies the key owner and never guesses a user for organization keys', async () => {
    expect((await request('GET','/me',undefined,null)).statusCode).toBe(401);
    expect((await request('GET','/me',undefined,limited)).json()).toMatchObject({org:{id:'org_'+orgId},user:null});
    const [owner] = await db.insert(users).values({orgId, email:orgId+'@example.test'}).returning();
    const secret = await issue(orgId, []);
    await db.update(apiKeys).set({userId:owner.id}).where(eq(apiKeys.keyHash,createHash('sha256').update(secret).digest('hex')));
    expect((await request('GET','/me',undefined,secret)).json().user.email).toBe(owner.email);
    expect((await request('GET','/deployments',undefined,secret)).statusCode).toBe(403);
  });

  test('recent jobs use submission time and retain chronological cursor order', async () => {
    const dep = (await request('POST','/deployments',{name:'History',containerImage:'test:1'},outsider)).json();
    const stored = [];
    for (const year of [2022,2023,2024]) {
      const [row] = await db.insert(jobs).values({orgId:otherOrg,deploymentId:dep.id.slice(4),
        createdAt:new Date(year+'-01-01T00:00:00Z'),status:'pending'}).returning({id:jobs.id});
      stored.push('job_'+row.id);
    }
    const page = async query => (await request('GET','/jobs?order=recent&limit=1&status=pending'+query,undefined,outsider)).json();
    expect((await page('')).data[0].id).toBe(stored[2]);
    expect((await page('&after='+stored[2])).data[0].id).toBe(stored[1]);
    expect((await page('&before='+stored[1])).data[0].id).toBe(stored[2]);
    const scoped='/jobs?order=recent&deploymentId='+dep.id+'&start=2023-01-01&end=2023-12-31';
    expect((await request('GET',scoped,undefined,outsider)).json().data.map(j=>j.id)).toEqual([stored[1]]);
    expect((await request('GET',scoped)).json().data).toEqual([]);
    const analytics='/usage/analytics?start=2023-01-01&end=2023-12-31';
    expect((await request('GET',analytics,undefined,outsider)).json().daily).toEqual([{day:'2023-01-01',jobs:1}]);
    expect((await request('GET',analytics)).json().daily).toEqual([]);
  });

  test('dashboard key management is tenant-scoped and returns the secret only when issued', async () => {
    expect((await request('POST','/keys',{name:'denied',access:'operate'},limited)).statusCode).toBe(403);
    const created=await request('POST','/keys',{name:'Dashboard reader',access:'read'});
    expect(created.statusCode).toBe(201);
    const secret=created.json().key;
    const list=await request('GET','/keys');
    expect(list.body).not.toContain(secret);
    const id=list.json().keys.find(k=>k.name==='Dashboard reader').id;
    expect((await request('DELETE','/keys/'+id,undefined,outsider)).statusCode).toBe(404);
    expect((await request('GET','/keys',undefined,secret)).statusCode).toBe(403);
    expect((await request('GET','/jobs',undefined,secret)).statusCode).toBe(200);
    expect((await request('DELETE','/keys/'+id)).statusCode).toBe(204);
    expect((await request('GET','/me',undefined,secret)).statusCode).toBe(401);
  });

  test('auth, deployment CRUD, pagination and tenant isolation', async () => {
    expect((await request('GET','/deployments', undefined, null)).statusCode).toBe(401);
    expect((await request('GET','/deployments', undefined, expired)).statusCode).toBe(401);
    expect((await request('GET','/deployments', undefined, limited)).statusCode).toBe(403);
    const pricing = (await request('GET','/pricing', undefined, null)).json();
    expect(pricing.marginPercent).toBe(0);
    expect(pricing.pricing).toHaveLength(5);
    for (const rate of pricing.pricing) expect(rate.scopeFeePerSecond).toBe('0.000000');
    expect((await request('GET','/pricing', undefined, limited)).statusCode).toBe(403);
    const deployment = { name: 'Flux Test', containerImage: 'example/flux:1' };
    const created = await request('POST','/deployments',deployment);
    expect(created.statusCode).toBe(201);
    const {id, slug} = created.json();
    expect(slug).toBe('flux-test');
    expect((await request('POST','/deployments',deployment)).statusCode).toBe(409);
    expect((await request('GET','/deployments/'+id, undefined, outsider)).statusCode).toBe(404);
    expect((await request('PATCH','/deployments/'+id,{minWorkers: 20})).statusCode).toBe(400);
    expect((await request('PATCH','/deployments/'+id,{status:'paused'})).json().status).toBe('paused');
    expect((await request('POST','/jobs',{ deploymentId: id, input:{} })).statusCode).toBe(409);
    await request('POST','/deployments',{ ...deployment, name:'Second' });
    const first = (await request('GET','/deployments?limit=1')).json();
    const next = (await request('GET','/deployments?limit=1&after='+first.pageInfo.endCursor)).json();
    expect(next.data[0].id).not.toBe(first.data[0].id);
    expect((await request('GET','/deployments?limit=1&before='+next.pageInfo.startCursor)).json().data[0].id).toBe(first.data[0].id);
    expect((await request('DELETE','/deployments/'+id)).statusCode).toBe(204);
    expect((await request('GET','/deployments/'+id)).statusCode).toBe(404);
    expect((await request('POST','/deployments', deployment)).statusCode).toBe(201);
    expect((await request('GET','/deployments?match=flux-test')).json().data).toHaveLength(1);
    const [stored] = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, createHash('sha256').update(token).digest('hex')));
    expect(stored.lastUsedAt).toBeInstanceOf(Date);
  });

  test('estimates, queue priority, cancellation, completion, output and exactly-once usage', async () => {
    const dep = (await request('POST','/deployments',{name:'Metered', containerImage:'test:1'})).json();
    const body = { deploymentId: dep.id, input: {width:1024}, priority: 2 };
    const quotes = (await request('POST','/jobs/estimate',{ deploymentId:dep.id, input:body.input })).json();
    expect(quotes.estimates.map(e => e.option)).toEqual(['fastest','balanced','cheapest']);
    for (const e of quotes.estimates) expect(e).toMatchObject({ provider: 'local', estimatedCostUsd: 0, scopeFeeUsd: '0.000000' });
    const submit = await request('POST','/jobs',{...body,options:{maxCostUsd:0}});
    expect(submit.statusCode).toBe(202);
    const job = submit.json();
    expect(job.status).toBe('queued');
    expect(job.cost).toBeNull();
    const message = await queue.getJob(job.id);
    expect(message.opts.priority).toBe(2);
    expect(message.opts.attempts).toBe(4);
    expect(queue.qualifiedName).toBe('scope:jobs:execute');
    expect((await request('POST','/jobs/'+job.id+'/cancel',undefined,outsider)).statusCode).toBe(404);
    expect((await request('GET','/jobs/'+job.id+'/output')).statusCode).toBe(404);
    expect((await request('POST','/jobs/'+job.id+'/cancel')).json().status).toBe('cancelled');
    expect(await queue.getJob(job.id)).toBeUndefined();
    expect((await request('POST','/jobs/'+job.id+'/cancel')).statusCode).toBe(409);
    const completed = (await request('POST','/jobs',body)).json();
    const id = completed.id.slice(4);
    expect(await startJob(db, orgId, id, {gpuType:'a10g',provider:'aws',region:'us-east-1'})).toBe(true);
    const result = {status:'completed', gpuMs:30000n, output:{ ok:true }, outputUrl:'https://example.com/result'};
    await Promise.all([finishJob(db, orgId, id, result), finishJob(db, orgId, id, result)]);
    const details = (await request('GET','/jobs/'+completed.id)).json();
    expect(details.cost).toMatchObject({ cloudCostUsd: '0.008333', scopeFeeUsd: '0.000000', totalCostUsd: '0.008333' });
    expect(details.providerUsed).toBe('aws');
    expect((await request('GET','/jobs/'+completed.id+'/output')).headers.location).toBe(result.outputUrl);
    expect((await request('GET','/jobs?status=completed')).json().data.map(j => j.id)).toEqual([completed.id]);
    const usage = (await request('GET','/usage')).json();
    expect(usage.summary).toMatchObject({completedJobs:1,totalJobs:1,totalGpuSeconds:30});
    expect((await request('GET','/usage/breakdown')).json().byGpuType[0].jobs).toBe(1);
    expect((await request('GET','/usage?start=2024-01-01&end=2024-01-31')).json().summary.totalJobs).toBe(0);
    expect((await request('GET','/usage?start=2024-02-30')).statusCode).toBe(400);

    const failed = (await request('POST','/jobs',body)).json();
    await startJob(db, orgId, failed.id.slice(4), {gpuType:'a10g',provider:'aws',region:'us-east-1'});
    expect((await request('POST','/jobs/'+failed.id+'/cancel')).statusCode).toBe(409);
    await finishJob(db, orgId, failed.id.slice(4), {status:'failed', gpuMs:1200n, error:'Timed out', errorCode:'TIMEOUT'});
    expect((await request('GET','/jobs/'+failed.id)).json()).toMatchObject({status:'failed',errorCode:'TIMEOUT'});
    expect((await request('GET','/usage')).json().summary).toMatchObject({failedJobs:1,totalGpuSeconds:32});
    expect((await request('GET','/usage',undefined,outsider)).json().summary.totalJobs).toBe(0);
  });

  test('local execution records zero cost even when an older worker reports a simulated GPU rate', async () => {
    const dep = (await request('POST', '/deployments', { name: 'Local cost', containerImage: 'test:1' })).json();
    const job = (await request('POST', '/jobs', { deploymentId: dep.id, input: {}, options: { maxCostUsd: 0 } })).json();
    const id = job.id.slice(4);
    await startJob(db, orgId, id, { gpuType: 'a10g', provider: 'local', region: 'local' });
    await finishJob(db, orgId, id, { status: 'completed', gpuMs: 45000n, hourlyCents: 100 });
    const [record] = await db.select().from(usageRecords).where(eq(usageRecords.jobId, id));
    expect(record).toMatchObject({ gpuSeconds: 45, costUsd: '0.000000', cloudCostUsd: '0.000000', scopeFeeUsd: '0.000000' });
  });

  test('a committed submission survives failed Redis publication', async () => {
    const dep = (await request('POST','/deployments',{name:'Replay', containerImage:'test:1'})).json();
    const unavailable = { getBackend: () => ({ redisVersion: '7' }), add: async () => { throw new Error('offline'); } };
    const service = jobService(db, unavailable, () => {});
    const job = await service.submit(orgId, { deploymentId:dep.id, input:{}, priority:17, options:{mode:'balanced',allowSpot:true} });
    expect(job.status).toBe('pending');
    await reconcileJobs(db, queue, e => { throw e; });
    expect((await service.get(orgId, job.id)).status).toBe('queued');
    expect((await queue.getJob(job.id)).opts.priority).toBe(17);
  });
});
