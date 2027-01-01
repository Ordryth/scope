import { lambdaApi, lambdaHeaders } from '../feeds.js';
import type { RemotePool } from '../config.js';
import { request, resourceName, type Executor } from './contract.js';
import { bootstrap } from './bootstrap.js';

const lambda = <T>(path: string, method?: string, body?: unknown) =>
  request<T>(lambdaApi + path, lambdaHeaders().authorization, method, body);

export function lambdaExecutor(p: Extract<RemotePool, { provider: 'lambda' }>): Executor {
  return {
    async launch(s, u, desktop) {
      const result = await lambda<{ data: { instance_ids: string[] } }>(
        '/instance-operations/launch',
        'POST',
        {
          region_name: p.region,
          instance_type_name: p.instanceType,
          ssh_key_names: [p.sshKey],
          ...(p.image ? { image: { id: p.image } } : {}),
          name: resourceName(s),
          user_data: bootstrap(s, u, desktop),
        },
      );
      if (!result.data.instance_ids[0]) throw new Error('Lambda did not return an instance ID');
      return result.data.instance_ids[0];
    },
    async observe(s, remoteId, desktop) {
      const id = resourceName(s);
      type Vm = { id: string; name: string; status: string };
      const vm = remoteId
        ? (await lambda<{ data: Vm }>('/instances/' + encodeURIComponent(remoteId))).data
        : (await lambda<{ data: Vm[] }>('/instances')).data.find((v) => v.name === id);
      if (!vm) return { state: 'missing' };
      if (vm.name !== id) throw Error('Unexpected Lambda instance name.');
      if (desktop && vm.status==='terminated') return {state:'missing'};
      if (desktop && vm.status==='terminating') return {state:'failed',id:vm.id,deleting:true};
      return {
        id: vm.id,
        state:
          vm.status === 'active'
            ? 'running'
            : ['terminated', 'terminating', 'unhealthy'].includes(vm.status)
              ? 'failed'
              : 'queued',
      };
    },
    async release(_s, remoteId) {
      if (remoteId) await lambda('/instance-operations/terminate', 'POST', { instance_ids: [remoteId] });
    },
  };
}
