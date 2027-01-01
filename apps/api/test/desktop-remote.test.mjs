import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { launch, release } from '../dist/market/executors.js';
vi.mock('google-auth-library', async (original) => ({
  ...(await original()),
  GoogleAuth: class {
    async getAccessToken() {
      return 'test-identity';
    }
  },
}));
vi.mock('../dist/market/artifacts.js', () => ({
  azureIdentity: { getToken: async () => ({ token: 'fixture' }) },
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const s = {
  id: randomUUID(),
  org: randomUUID(),
  image: 'registry.example.org/desktop@sha256:' + 'c'.repeat(64),
  gpu: 'l4',
  cards: 1,
  timeout: 300,
  env: {
    SCOPE_DESKTOP_SIGNAL: 'https://scope.example.org/signal',
    SCOPE_DESKTOP_TOKEN: 'test',
    SCOPE_EXPIRES_AT: '2000000000',
    SCOPE_IDLE_MINUTES: '10',
  },
};
const options = { diskGb: 100 },
  upload = { archive: '', receipt: '', blob: false };

for (const provider of ['gcp', 'azure', 'lambda']) {
  test(provider + ' launches a session in the selected pool and releases its provider resource', async () => {
    const calls = [];
    const pool = {
      provider,
      region: 'region',
      instanceType: 'machine',
      cards: 1,
      gpu: 'l4',
      spot: false,
      project: 'test-project',
      bootImage: 'gpu-os',
      serviceAccount: 'batch@example.org',
      sshKey: 'key',
      endpoint: 'https://pool.example.org',
      pool: 'existing-pool',
    };
    vi.stubEnv('LAMBDA_API_KEY', 'fixture');
    vi.stubGlobal('fetch', async (url, options) => {
      calls.push({ url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
      const data = url.includes('/nodes?')
        ? { value: [{ state: 'idle', isDedicated: true }] }
        : url.includes('/pools/')
          ? { vmSize: 'machine', currentLowPriorityNodes: 0, targetLowPriorityNodes: 0 }
          : url.endsWith('/launch')
            ? { data: { instance_ids: ['instance-test'] } }
            : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    });
    const remote = await launch(pool, s, upload, options);
    const submit = calls.find(
      (c) => c.method === 'POST' && (provider !== 'azure' || c.url.includes('/tasks?')),
    );
    expect(submit).toBeDefined();
    if (provider === 'gcp') {
      expect(submit.url).toContain('/projects/test-project/locations/region/jobs?jobId=scope-' + s.id);
      expect(submit.body.allocationPolicy.instances[0].policy.bootDisk).toEqual({
        image: 'gpu-os',
        sizeGb: '100',
      });
      expect(submit.body.taskGroups[0].taskSpec.runnables[0].script.text).toContain("os.execv('/bin/bash'");
    } else if (provider === 'azure') {
      expect(calls.find((c) => c.body?.poolInfo)?.body.poolInfo.poolId).toBe(pool.pool);
      expect(Buffer.from(submit.body.environmentSettings[0].value, 'base64').toString()).toContain(
        "os.execv('/bin/bash'",
      );
    } else {
      expect(submit.body).toMatchObject({
        region_name: 'region',
        instance_type_name: 'machine',
        name: 'scope-' + s.id,
      });
      expect(submit.body.user_data).toContain("os.execv('/bin/bash'");
      expect(remote).toBe('instance-test');
    }
    await release(pool, s, remote);
    const stop = calls.at(-1);
    if (provider === 'lambda') expect(stop.body.instance_ids).toEqual(['instance-test']);
    else {
      expect(stop.method).toBe('DELETE');
      expect(stop.url).toContain('/jobs/scope-' + s.id);
    }
  });
}

test('GCP replays a named create only when Batch reports ALREADY_EXISTS', async () => {
  const pool = {provider:'gcp', project:'project', region:'west', instanceType:'gpu-node'};
  const conflict = status => globalThis.Response.json({error:{status}}, {status:409});
  vi.stubGlobal('fetch', async () => conflict('ALREADY_EXISTS'));
  await expect(launch(pool,s,upload,options)).resolves.toBe('scope-' + s.id);
  vi.stubGlobal('fetch', async () => conflict('ABORTED'));
  await expect(launch(pool,s,upload,options)).rejects.toMatchObject({status:409,code:'ABORTED'});
});
