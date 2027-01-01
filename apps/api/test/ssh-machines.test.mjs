import { randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { sshMachine } from '../dist/market/ssh-machines.js';

vi.mock('../dist/market/providers/gcp.js', () => ({ gcpToken: async () => 'Bearer fixture' }));
vi.mock('../dist/market/artifacts.js', () => ({ azureIdentity: { getToken: async () => ({ token: 'fixture' }) } }));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const json = (body, status = 200) => globalThis.Response.json(body, { status });
const missing = () => json({}, 404);
const task = () => ({ id: randomUUID(), publicKey: 'ssh-ed25519 fixture-key', cards: 1 });

test('Lambda provisions an Ubuntu key from user data and releases the named machine', async () => {
  vi.stubEnv('LAMBDA_API_KEY', 'fixture');
  const launch = task();
  let data, terminated = [];
  vi.stubGlobal('fetch', async (url, init) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/launch')) {
      data = JSON.parse(init.body);
      return json({ data: { instance_ids: ['vm-id'] } });
    }
    if (path.endsWith('/terminate')) {
      terminated = JSON.parse(init.body).instance_ids;
      return json({});
    }
    return json({ data: data && !terminated.length ? [{ id: 'vm-id', name: data.name, status: 'active', ip: '203.0.113.2' }] : [] });
  });
  const vm = sshMachine({ provider: 'lambda', region: 'us-west-1', instanceType: 'gpu_1x_a10', sshKey: 'operator-key' },
    { provider: 'lambda', diskGb: 50 }, launch);
  await vm.create();
  expect(data).toMatchObject({ name: 'scope-ssh-' + launch.id, ssh_key_names: ['operator-key'] });
  expect(data.user_data).toContain('/home/ubuntu/.ssh/authorized_keys');
  expect(await vm.observe()).toMatchObject({ host: '203.0.113.2' });
  expect(await vm.release()).toBe(false);
  expect(terminated).toEqual(['vm-id']);
  expect(await vm.release()).toBe(true);
});

test('GCP uses an instance-scoped public key and releases only owned instances', async () => {
  const launch = task();
  let submitted, deleted = false, label = launch.id;
  vi.stubGlobal('fetch', async (url, init) => {
    const target = new URL(url);
    if (init.method === 'POST') {
      expect(target.searchParams.get('requestId')).toBe(launch.id);
      submitted = JSON.parse(init.body);
      return json({});
    }
    if (init.method === 'DELETE') {
      expect(target.searchParams.get('requestId')).not.toBe(launch.id);
      deleted = true;
      return json({});
    }
    if (deleted) return missing();
    return json({ status: 'RUNNING', labels: { 'scope-workstation': label },
      networkInterfaces: [{ accessConfigs: [{ natIP: '203.0.113.3' }] }] });
  });
  const vm = sshMachine({ provider: 'gcp', project: 'project', region: 'us-central1', instanceType: 'g2-standard-4', bootImage: 'projects/project/global/images/gpu' },
    { provider: 'gcp', diskGb: 50, zone: 'us-central1-a', subnet: 'projects/project/regions/us-central1/subnetworks/test', sshTag: 'scope-ssh' }, launch);
  await vm.create();
  expect(submitted.serviceAccounts).toEqual([]);
  expect(submitted.metadata.items).toContainEqual({ key: 'ssh-keys', value: 'ubuntu:' + launch.publicKey });
  expect(submitted.labels['scope-workstation']).toBe(launch.id);
  expect(await vm.observe()).toMatchObject({ host: '203.0.113.3' });
  label = 'foreign';
  await expect(vm.release()).rejects.toThrow('Unexpected GCP workstation identity');
  label = launch.id;
  expect(await vm.release()).toBe(false);
  expect(await vm.release()).toBe(true);
});

test('Azure creates its dedicated IP, NIC and VM and removes them in dependency order', async () => {
  const launch = task();
  const subscription = randomUUID();
  const resources = new Map(), released = [];
  vi.stubGlobal('fetch', async (url, init) => {
    const target = new URL(url);
    const type = target.pathname.split('/').at(-2);
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      resources.set(type, { ...body, properties: { ...body.properties, provisioningState: 'Succeeded', ipAddress: '203.0.113.4' } });
      return json({});
    }
    if (init.method === 'DELETE') {
      released.push(type);
      resources.delete(type);
      return json({});
    }
    return resources.has(type) ? json(resources.get(type)) : missing();
  });
  const vm = sshMachine({ provider: 'azure', region: 'eastus', instanceType: 'Standard_NC4as_T4_v3' },
    { provider: 'azure', subscription, resourceGroup: 'scope-rg', diskGb: 50,
      subnetId: '/subscriptions/' + subscription + '/resourceGroups/scope-rg/providers/Microsoft.Network/virtualNetworks/test/subnets/test',
      image: { publisher: 'publisher', offer: 'ubuntu-gpu', sku: 'sku', version: 'latest' } }, launch);
  await vm.create();
  await vm.create();
  await vm.create();
  const body = resources.get('virtualMachines');
  expect(body).not.toHaveProperty('identity');
  expect(body.properties.osProfile.linuxConfiguration).toMatchObject({ disablePasswordAuthentication: true,
    ssh: { publicKeys: [{ keyData: launch.publicKey }] } });
  expect(body.properties.storageProfile.osDisk.deleteOption).toBe('Delete');
  expect(await vm.observe()).toMatchObject({ host: '203.0.113.4' });
  for (let i = 0; i < 3; i++) expect(await vm.release()).toBe(false);
  expect(await vm.release()).toBe(true);
  expect(released).toEqual(['virtualMachines', 'networkInterfaces', 'publicIPAddresses']);
});
