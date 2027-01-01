import process from 'node:process';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { browserSessions, createDatabase, deployments, organizations, users, cloudConnections, jobs, usageRecords } from '@scope/db';
import { buildServer } from '../dist/server.js';

describe.skipIf(!process.env.DATABASE_URL)('hosted workspace boundaries', () => {
  let database, app, org, user, dep;
  const raw = randomBytes(32).toString('base64url');
  const cookie = '__Host-scope-session=' + raw,
    origin = 'https://console.example.org';
  beforeAll(async () => {
    vi.stubEnv('SCOPE_OIDC_ISSUER', 'https://issuer.example.org');
    vi.stubEnv('SCOPE_OIDC_CLIENT_ID', 'test');
    vi.stubEnv('SCOPE_PUBLIC_ORIGIN', origin);
    vi.stubEnv('SCOPE_TRUSTED_PRINCIPAL', 'arn:aws:iam::111111111111:role/test');
    vi.stubEnv('SCOPE_API_BACKGROUND_TASKS', 'false');
    database = createDatabase(process.env.DATABASE_URL);
    [org] = await database.db
      .insert(organizations)
      .values({ name: 'Hosted boundary', requiresConnection: true })
      .returning();
    [user] = await database.db
      .insert(users)
      .values({ orgId: org.id, email: raw + '@example.org', role: 'owner' })
      .returning();
    [dep] = await database.db
      .insert(deployments)
      .values({ name: 'Boundary test', slug: 'boundary', orgId: org.id, containerImage: 'image' })
      .returning();
    await database.db
      .insert(browserSessions)
      .values({
        userId: user.id,
        digest: createHash('sha256').update(raw).digest('hex'),
        expiresAt: new Date(Date.now() + 60000),
      });
    app = buildServer(async () => {}, { db: database.db, queue: {} });
  });
  afterAll(async () => {
    await app?.close();
    if (user) await database.db.delete(browserSessions).where(eq(browserSessions.userId, user.id));
    if (org) {
      await database.db.delete(usageRecords).where(eq(usageRecords.orgId, org.id));
      await database.db.delete(jobs).where(eq(jobs.orgId, org.id));
      await database.db.delete(cloudConnections).where(eq(cloudConnections.orgId, org.id));
      await database.db.delete(deployments).where(eq(deployments.orgId, org.id));
      await database.db.delete(users).where(eq(users.orgId, org.id));
      await database.db.delete(organizations).where(eq(organizations.id, org.id));
    }
    await database?.close();
    vi.unstubAllEnvs();
  });
  test('a cookie authenticates the owner, rejects foreign-origin mutations and cannot spend operator funds', async () => {
    const me = await app.inject({ url: '/v1/me', headers: { cookie } });
    expect(me.json().org.id).toBe('org_' + org.id);
    const payload = { deploymentId: 'dep_' + dep.id, input: {} };
    const submit = async (headers, body) =>
      app.inject({ method: 'POST', url: '/v1/jobs', headers, payload: body });
    expect((await submit({ cookie, origin: 'https://foreign.example' }, payload)).statusCode).toBe(403);
    expect((await submit({ cookie, origin }, payload)).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/v1/jobs/estimate', headers: { cookie, origin }, payload })).statusCode).toBe(409);
    const wrong = await submit(
      { cookie, origin },
      { ...payload, connectionId: '00000000-0000-4000-a000-000000000001' },
    );
    expect(wrong.statusCode).toBe(409);
    const list = await app.inject({ url: '/v1/cloud-connections', headers: { cookie } });
    expect(list.json()).toMatchObject({
      requiresConnection: true,
      supportedProviders: ['aws','gcp','azure','coreweave','lambda','runpod'],
      connections: [],
    });
    // Paired installations can register runners with no AWS role on the control plane.
    vi.stubEnv('SCOPE_TRUSTED_PRINCIPAL', '');
    vi.stubEnv('SCOPE_PAIRED_RUNNERS_ENABLED', 'true');
    const paired = buildServer(async () => {}, { db: database.db, queue: {} });
    try {
      const catalog = await paired.inject({ url: '/v1/cloud-connections', headers: { cookie } });
      expect(catalog.json().supportedProviders).toEqual(['gcp','azure','coreweave','lambda','runpod']);
      const blocked = await paired.inject({ method: 'POST', url: '/v1/cloud-connections', headers: { cookie, origin },
        payload: {provider:'aws',name:'test',region:'us-east-1',configuration:{roleArn:'arn:aws:iam::111111111111:role/scope-customer/test'}} });
      expect(blocked.statusCode).toBe(409);
      const pairedResponse = await paired.inject({ method:'POST', url:'/v1/cloud-connections', headers:{cookie,origin},
        payload:{provider:'gcp',name:'Paired without AWS',region:'us-central1',configuration:{}} });
      expect(pairedResponse.statusCode).toBe(201);
    } finally {
      await paired.close();
      vi.stubEnv('SCOPE_TRUSTED_PRINCIPAL', 'arn:aws:iam::111111111111:role/test');
    }
    expect(
      (await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: { cookie, origin } }))
        .statusCode,
    ).toBe(204);
    expect((await app.inject({ url: '/v1/me', headers: { cookie } })).statusCode).toBe(401);
  });
  test('pairs five isolated provider runners, records provider costs once per job, and renews output links', async () => {
    const token=randomBytes(32).toString('hex');
    await database.db.insert(browserSessions).values({userId:user.id,digest:createHash('sha256').update(token).digest('hex'),expiresAt:new Date(Date.now()+60000)});
    const userHeaders={cookie:'__Host-scope-session='+token,origin};
    const api=(path,method='GET',payload,headers=userHeaders)=>app.inject({url:'/v1'+path,method,headers,payload});
    const image='registry.example/model@sha256:'+'a'.repeat(64);
    await database.db.update(deployments).set({containerImage:image,gpuType:'h100',gpuCount:2}).where(eq(deployments.id,dep.id));
    let other;
    for(const provider of ['gcp','azure','coreweave','lambda','runpod']){
      const response=await api('/cloud-connections','POST',{provider,name:'test',region:'east',configuration:{}});
      expect(response.statusCode).toBe(201);
      const {id,pairing}=response.json(), runner={authorization:'Bearer '+pairing.token};
      const poll='/runners/'+id+'/poll', profile={provider,region:'east',ready:true,instance:randomUUID(),
        gpu:'h100',cards:2,vram:80,hourlyMicros:1000000,instanceType:'fixture',trustedImages:[image]};
      const route='/cloud-connections/'+id;
      const draft=await api(route+'/runner-config');
      expect(draft.headers['content-disposition']).toContain('runner.json');
      expect(draft.json()).toMatchObject({pool:{provider,region:'east',spot:false},hourlyMicros:null});
      expect(draft.body).not.toContain(pairing.token);
      expect((await api('/cloud-connections/'+randomUUID()+'/runner-config')).statusCode).toBe(404);
      expect((await api(route+'/test','POST',{})).statusCode).toBe(409);
      expect((await api(poll,'POST',{...profile,region:'wrong'},runner)).statusCode).toBe(409);
      expect((await api(poll,'POST',{...profile,ready:false},runner)).statusCode).toBe(200);
      expect((await api(route+'/test','POST',{})).json().error.message).toMatch(/online.*provider check failed/);
      const body={connectionId:id,deploymentId:'dep_'+dep.id,input:{prompt:'hi'}};
      expect((await api('/jobs','POST',body)).statusCode).toBe(409);
      if(other) expect((await api(poll,'POST',profile,other)).statusCode).toBe(401);
      expect((await api(poll,'POST',profile,runner)).statusCode).toBe(200);
      expect((await api(route+'/test','POST',{})).json().status).toBe('verified');
      const approval='/cloud-connections/'+id+'/image-approval?image='+encodeURIComponent(image);
      expect((await api(approval)).json()).toEqual({approved:true});
      expect((await api(approval.replace(/a{64}$/, 'b'.repeat(64)))).json()).toEqual({approved:false});
      expect((await api(approval.replace(id,randomUUID()))).statusCode).toBe(404);
      expect((await api(poll,'POST',{...profile,instance:randomUUID()},runner)).statusCode).toBe(409);
      const prepare = () => api(route+'/first-job','POST',{});
      expect((await prepare()).statusCode).toBe(409); // An older runner may only have trustedImages.
      expect((await api(poll,'POST',{...profile,firstJobImage:image.replace(/a{64}$/, 'b'.repeat(64))},runner)).statusCode).toBe(400);
      profile.firstJobImage = image;
      expect((await api(poll,'POST',profile,runner)).statusCode).toBe(200);
      await database.db.update(cloudConnections).set({testedAt:new Date(0)}).where(eq(cloudConnections.id,id));
      expect((await prepare()).statusCode).toBe(409);
      await api(poll,'POST',profile,runner);
      const example = await prepare();
      expect(example.statusCode).toBe(200);
      expect(example.json()).toMatchObject({image,pools:[{gpu:'h100',cards:2,vram:80}]});
      body.deploymentId=example.json().deploymentId;
      expect((await prepare()).json().deploymentId).toBe(body.deploymentId);
      const quote=await api('/jobs/estimate','POST',body);
      expect(quote.json().estimates[0].provider).toBe(provider);
      expect(quote.json().attempts).toBe(1);
      expect(Number(quote.json().reservedCostUsd)).toBeCloseTo(2 * 120 / 3600, 6);
      const submit=await api('/jobs','POST',body);
      expect(submit.statusCode).toBe(202);
      const items=(await api(poll,'POST',profile,runner)).json().tasks;
      expect(items).toHaveLength(1);
      expect(items[0].spec.cards).toBe(2);
      expect(items[0].spec.command).toEqual(provider === 'runpod' ? ['python3','/smoke.py'] : undefined);
      const path='/runners/'+id+'/jobs/'+items[0].jobId;
      const done={status:'completed',gpuMs:'3000'};
      expect((await api(path,'POST',done,runner)).statusCode).toBe(204);
      expect((await api(path,'POST',done,runner)).statusCode).toBe(204);
      const url=provider==='gcp'?'https://storage.googleapis.com/test/fixture':provider==='azure'?
        'https://test.blob.core.windows.net/outputs/fixture':'https://test.s3.us-east-1.amazonaws.com/fixture';
      expect((await api(path,'POST',{downloadUrl:url},runner)).statusCode).toBe(204);
      const output=await api('/jobs/'+submit.json().id+'/output?link=1');
      expect(output.json().url).toBe(url);
      const usage=await database.db.select().from(usageRecords).where(eq(usageRecords.jobId,items[0].jobId));
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({ provider, scopeFeeUsd: '0.000000', costUsd: usage[0].cloudCostUsd });
      other=runner;
    }
  });
});
