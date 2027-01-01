import { expect, test, vi } from 'vitest';
import { observe, release } from '../dist/market/executors.js';
import { launchPod, observePod, releasePod } from '../dist/market/providers/runpod.js';

test('RunPod uses matching regional capacity, bounded pricing and a replay key', async () => {
  vi.stubEnv('RUNPOD_API_KEY','test-key');
  const calls=[];
  const pool={region:'US-KS-2',instanceType:'A100 PCIe',cards:1,diskGb:20,modelCommand:['python3','/model.py'],coldStartSeconds:120};
  const s={id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',image:'model@sha256:'+'1'.repeat(64),env:{SCOPE_JOB_INPUT:'{"x":1}'},
    timeout:120,cards:1,maxHourlyMicros:1000000};
  const catalog={gpus:[{id:'A100 PCIe',maxCount:{secure:1},price:{secure:1},dataCenters:[{id:'US-KS-2',availability:'HIGH'}]}]};
  vi.stubGlobal('fetch',async (url,init)=>{
    const path = new globalThis.URL(url).pathname;
    calls.push({path,...init});
    if(path==='/v2/catalog/gpus') return globalThis.Response.json(catalog);
    if(init.method==='DELETE') return new globalThis.Response(null,{status:204});
    return globalThis.Response.json({id:'pod-id',name:'scope-'+s.id,status:'RUNNING'});
  });
  try {
    await expect(launchPod(pool,{...s,maxHourlyMicros:999999},{archive:'upload',receipt:'receipt',blob:false})).rejects.toThrow('409');
    expect(calls.some(c=>c.method==='POST')).toBe(false);
    expect(await launchPod(pool,s,{archive:'upload',receipt:'receipt',blob:false})).toBe('pod-id');
    const post=calls.find(c=>c.method==='POST');
    expect(post.headers['Idempotency-Key']).toBe(s.id);
    const body=JSON.parse(post.body);
    expect(body.env.RUNPOD_API_KEY).toBeUndefined();
    expect(body.restarts).toEqual({policy:'NEVER',terminateOnExit:true});
    expect(body.dataCenterIds).toEqual(['US-KS-2']);
    expect(JSON.parse(body.env.SCOPE_POD_TASK).argv).toEqual(pool.modelCommand);
    expect((await observePod('scope-'+s.id,'pod-id')).state).toBe('running');
    await releasePod('pod-id');
    expect(calls.at(-1)).toMatchObject({path:'/v2/pods/pod-id',method:'DELETE'});
  } finally {vi.unstubAllGlobals();vi.unstubAllEnvs();}
});

test('runner treats a deleted RunPod resource as missing and propagates an authorization failure', async () => {
  vi.stubEnv('RUNPOD_API_KEY','fixture');
  const pool={provider:'runpod'}, spec={id:'job'};
  try {
    vi.stubGlobal('fetch',async () => new globalThis.Response(null,{status:404}));
    await expect(observe(pool,spec,'pod')).resolves.toEqual({state:'missing'});
    await expect(release(pool,spec,'pod')).resolves.toBeUndefined();
    vi.stubGlobal('fetch',async () => new globalThis.Response(null,{status:403}));
    await expect(observe(pool,spec,'pod')).rejects.toMatchObject({status:403});
    await expect(release(pool,spec,'pod')).rejects.toMatchObject({status:403});
  } finally {vi.unstubAllGlobals();vi.unstubAllEnvs();}
});
