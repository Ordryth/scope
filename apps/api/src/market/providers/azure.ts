import { azureIdentity } from '../artifacts.js';
import type { RemotePool } from '../config.js';
import { HttpError, request, resourceName, type Executor } from './contract.js';
import { bootstrap } from './bootstrap.js';

type Azure = Extract<RemotePool, { provider: 'azure' }>;
async function azure<T>(p: Azure, path: string, method?: string, body?: unknown) {
  const token = await azureIdentity.getToken('https://batch.core.windows.net/.default');
  return request<T>(
    p.endpoint.replace(/\/$/, '') + path + '?api-version=2024-07-01.20.0',
    'Bearer ' + token.token,
    method,
    body,
    { 'ocp-date': new Date().toUTCString() },
  );
}
export async function azureDesktopDisk(p:Azure) {
  const info=await azure<{virtualMachineConfiguration?:{osDisk?:{diskSizeGB?:number}}}>(p,'/pools/'+encodeURIComponent(p.pool));
  const gb=info.virtualMachineConfiguration?.osDisk?.diskSizeGB;
  return gb && Number.isInteger(gb) && gb>0 ? gb : undefined;
}
export async function azurePoolCapacity(p: Azure) {
  const info = await azure<{
    vmSize: string;
    currentDedicatedNodes: number;
    currentLowPriorityNodes: number;
    targetDedicatedNodes: number;
    targetLowPriorityNodes: number;
  }>(p, '/pools/' + encodeURIComponent(p.pool));
  const mismatch = p.spot
    ? info.currentDedicatedNodes || info.targetDedicatedNodes
    : info.currentLowPriorityNodes || info.targetLowPriorityNodes;
  if (mismatch || info.vmSize.toLowerCase() !== p.instanceType.toLowerCase()) return 'unavailable';
  const nodes = await azure<{ value: { state: string; isDedicated: boolean }[] }>(
    p,
    '/pools/' + encodeURIComponent(p.pool) + '/nodes',
  );
  return nodes.value.some((n) => n.state === 'idle' && n.isDedicated !== p.spot) ? 'available' : 'limited';
}

export function azureExecutor(p: Azure): Executor {
  return {
    async launch(s, u, desktop) {
      const id = resourceName(s);
      if ((await azurePoolCapacity(p)) === 'unavailable') throw new HttpError(422);
      // A dedicated per-job Batch job and deterministic task ID survive either POST being replayed.
      try {
        await azure(p, '/jobs', 'POST', { id, poolInfo: { poolId: p.pool } });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409 && e.code === 'JobExists')) throw e;
      }
      const script = Buffer.from(bootstrap(s, u, desktop)).toString('base64');
      await azure(p, '/jobs/' + id + '/tasks', 'POST', {
        id: 'model',
        commandLine: '/bin/bash -c "printf %s $SCOPE_SCRIPT | base64 -d | bash"',
        environmentSettings: [{ name: 'SCOPE_SCRIPT', value: script }],
        constraints: { maxWallClockTime: 'PT' + (s.timeout + 300) + 'S', maxTaskRetryCount: 0 },
        userIdentity: { autoUser: { scope: 'task', elevationLevel: 'admin' } },
      });
      return id;
    },
    async observe(s) {
      const id = resourceName(s);
      const task = await azure<{
        state: string;
        nodeInfo?: { nodeId?: string };
        executionInfo?: {
          result: string;
          startTime: string;
          endTime: string;
          exitCode: number;
          requeueCount?: number;
          failureInfo?: { code: string };
        };
      }>(p, '/jobs/' + id + '/tasks/model');
      const node =
        p.spot && task.nodeInfo?.nodeId && task.state !== 'completed'
          ? await azure<{ state: string }>(
              p,
              '/pools/' + encodeURIComponent(p.pool) + '/nodes/' + encodeURIComponent(task.nodeInfo.nodeId),
            ).catch(() => undefined)
          : undefined;
      return {
        id,
        state:
          task.state === 'completed'
            ? task.executionInfo?.result === 'success'
              ? 'completed'
              : 'failed'
            : task.state === 'running'
              ? 'running'
              : 'queued',
        interrupted: node?.state === 'preempted' || task.executionInfo?.failureInfo?.code === 'NodePreempted',
        start: Date.parse(task.executionInfo?.startTime ?? ''),
        end: Date.parse(task.executionInfo?.endTime ?? ''),
      };
    },
    async release(s) {
      await azure(p, '/jobs/' + resourceName(s), 'DELETE');
    },
  };
}
