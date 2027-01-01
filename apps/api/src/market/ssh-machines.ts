import { z } from 'zod';
import { azureIdentity } from './artifacts.js';
import { lambdaApi, lambdaHeaders } from './feeds.js';
import { gcpToken } from './providers/gcp.js';
import { HttpError, request } from './providers/contract.js';
import type { RemotePool } from './config.js';
import type { sshTask } from '../services/ssh-workstations.js';

const diskGb = z.number().int().min(50).max(2048);
export const sshMachineConfig = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('lambda'), diskGb }),
  z.object({ provider: z.literal('gcp'), diskGb, zone: z.string().regex(/^[a-z0-9-]+$/),
    subnet: z.string().regex(/^projects\/[\w-]+\/regions\/[\w-]+\/subnetworks\/[\w-]+$/),
    sshTag: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/) }),
  z.object({ provider: z.literal('azure'), diskGb, subscription: z.string().uuid(),
    resourceGroup: z.string().regex(/^[\w.()-]+$/),
    subnetId: z.string().regex(/^\/subscriptions\/[a-f0-9-]+\/resourceGroups\/[\w.()-]+\/providers\/Microsoft\.Network\/virtualNetworks\/[\w.-]+\/subnets\/[\w.-]+$/i),
    image: z.object({ publisher: z.string(), offer: z.string(), sku: z.string(), version: z.string() }),
  }),
]);
type Config = z.infer<typeof sshMachineConfig>;
type Task = z.infer<typeof sshTask>;
type State = { present: boolean; host?: string; failed?: boolean };
async function optional<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try { return await operation(); }
  catch (error) {
    if (error instanceof HttpError && error.status === 404) return;
    throw error;
  }
}
const host = (value: unknown) => z.ipv4().safeParse(value).data;

export function sshMachine(pool: RemotePool, config: Config, task: Task) {
  const name = 'scope-ssh-' + task.id;
  if (pool.provider === 'lambda' && config.provider === 'lambda') {
    const api = <T>(path: string, method?: string, body?: object) =>
      request<T>(lambdaApi + path, lambdaHeaders().authorization, method, body);
    const lookup = async () => (await api<{ data: { name: string; id: string; ip?: string; status: string }[] }>('/instances'))
      .data.find(vm => vm.name === name && vm.status !== 'terminated');
    return {
      replay: false,
      async observe(): Promise<State> {
        const vm = await lookup();
        return { present: !!vm, host: vm?.status === 'active' ? host(vm.ip) : undefined, failed: vm?.status === 'unhealthy' };
      },
      async create() {
        const key = Buffer.from(task.publicKey + '\n').toString('base64');
        await api('/instance-operations/launch', 'POST', {
          region_name: pool.region, instance_type_name: pool.instanceType, ssh_key_names: [pool.sshKey], name,
          ...(pool.image && { image: { id: pool.image } }),
          user_data: `#!/bin/bash
set -eu
install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
printf '%s' '${key}' | base64 -d >>/home/ubuntu/.ssh/authorized_keys
chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
chmod 600 /home/ubuntu/.ssh/authorized_keys
`,
        });
      },
      async release() {
        const vm = await lookup();
        if (!vm) return true;
        if (vm.status !== 'terminating')
          await optional(() => api('/instance-operations/terminate', 'POST', { instance_ids: [vm.id] }));
        return false;
      },
    };
  }
  if (pool.provider === 'gcp' && config.provider === 'gcp') {
    if (!config.zone.startsWith(pool.region + '-') || !config.subnet.includes('/regions/' + pool.region + '/'))
      throw Error('Workstation network does not match the GCP pool region.');
    const base = 'https://compute.googleapis.com/compute/v1/projects/' + encodeURIComponent(pool.project) + '/zones/' + config.zone;
    const api = async <T>(path: string, method?: string, body?: object) => request<T>(base + path, await gcpToken(), method, body);
    const path = '/instances/' + name;
    const lookup = async () => {
      const vm = await optional(() => api<{ status: string; labels?: Record<string, string>;
        networkInterfaces?: { accessConfigs?: { natIP?: string }[] }[] }>(path));
      if (vm && vm.labels?.['scope-workstation'] !== task.id) throw Error('Unexpected GCP workstation identity.');
      return vm;
    };
    return {
      replay: true,
      async observe(): Promise<State> {
        const vm = await lookup();
        return { present: !!vm, failed: vm?.status === 'TERMINATED',
          host: vm?.status === 'RUNNING' ? host(vm.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP) : undefined };
      },
      async create() {
        try {
          await api('/instances?requestId=' + task.id, 'POST', {
            name, labels: { 'scope-workstation': task.id },
            machineType: 'zones/' + config.zone + '/machineTypes/' + pool.instanceType.split('+')[0],
            disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: pool.bootImage, diskSizeGb: String(config.diskGb) } }],
            networkInterfaces: [{ subnetwork: config.subnet, accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT' }] }],
            tags: { items: [config.sshTag] }, serviceAccounts: [],
            scheduling: { onHostMaintenance: 'TERMINATE', automaticRestart: false },
            ...(pool.accelerator && { guestAccelerators: [{
              acceleratorType: 'zones/' + config.zone + '/acceleratorTypes/' + pool.accelerator, acceleratorCount: task.cards,
            }] }),
            metadata: { items: [{ key: 'block-project-ssh-keys', value: 'TRUE' },
              { key: 'enable-oslogin', value: 'FALSE' }, { key: 'ssh-keys', value: 'ubuntu:' + task.publicKey }] },
          });
        } catch (error) {
          if (!(error instanceof HttpError && error.status === 409)) throw error;
        }
      },
      async release() {
        if (!await lookup()) return true;
        const deleteToken = (task.id[0] === '0' ? '1' : '0') + task.id.slice(1);
        const deleted = await optional(() => api(path + '?requestId=' + deleteToken, 'DELETE'));
        return !deleted;
      },
    };
  }
  if (pool.provider === 'azure' && config.provider === 'azure') {
    if (!config.subnetId.toLowerCase().startsWith('/subscriptions/' + config.subscription.toLowerCase() + '/'))
      throw Error('Workstation subnet must be in the selected Azure subscription.');
    const account = '/subscriptions/' + config.subscription + '/resourceGroups/' + config.resourceGroup + '/providers/';
    const ip = account + 'Microsoft.Network/publicIPAddresses/' + name;
    const nic = account + 'Microsoft.Network/networkInterfaces/' + name;
    const vm = account + 'Microsoft.Compute/virtualMachines/' + name;
    const api = async <T>(path: string, method?: string, body?: object) => {
      const token = await azureIdentity.getToken('https://management.azure.com/.default');
      const version = path === vm ? '2024-07-01' : '2024-05-01';
      return request<T>('https://management.azure.com' + path + '?api-version=' + version, 'Bearer ' + token.token, method, body);
    };
    type Resource = { tags?: Record<string, string>; properties?: { provisioningState?: string; ipAddress?: string } };
    async function lookup(path: string) {
      const resource = await optional(() => api<Resource>(path));
      if (resource && resource.tags?.['scope-workstation'] !== task.id) throw Error('Unexpected Azure workstation identity.');
      return resource;
    }
    async function ensure(path: string, properties: object) {
      const resource = await lookup(path);
      if (resource?.properties?.provisioningState === 'Failed') throw new HttpError(422);
      if (!resource) await api(path, 'PUT', { location: pool.region, tags: { 'scope-workstation': task.id }, ...properties });
      return resource?.properties?.provisioningState === 'Succeeded';
    }
    return {
      replay: true,
      async observe(): Promise<State> {
        const machine = await lookup(vm);
        const state = machine?.properties?.provisioningState;
        const address = state === 'Succeeded' ? await lookup(ip) : null;
        return { present: !!machine, failed: state === 'Failed', host: host(address?.properties?.ipAddress) };
      },
      async create() {
        if (!await ensure(ip, { sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } })) return;
        if (!await ensure(nic, { properties: { ipConfigurations: [{
          name: 'primary', properties: { publicIPAddress: { id: ip }, subnet: { id: config.subnetId }, privateIPAllocationMethod: 'Dynamic' },
        }] } })) return;
        await ensure(vm, { properties: {
          hardwareProfile: { vmSize: pool.instanceType },
          storageProfile: { imageReference: config.image, osDisk: { name, createOption: 'FromImage', diskSizeGB: config.diskGb, deleteOption: 'Delete' } },
          osProfile: { computerName: name, adminUsername: 'ubuntu', linuxConfiguration: { disablePasswordAuthentication: true,
            ssh: { publicKeys: [{ path: '/home/ubuntu/.ssh/authorized_keys', keyData: task.publicKey }] } } },
          networkProfile: { networkInterfaces: [{ id: nic, properties: { primary: true, deleteOption: 'Delete' } }] },
        } });
      },
      async release() {
        for (const path of [vm, nic, ip]) {
          if (await lookup(path)) {
            await optional(() => api(path, 'DELETE'));
            return false;
          }
        }
        return true;
      },
    };
  }
  throw Error('Workstation configuration does not match the provider runner.');
}
