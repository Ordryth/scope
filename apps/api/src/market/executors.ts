import { launchPod, observePod, releasePod } from './runpod.js';
import { spawn } from 'node:child_process';
import { GoogleAuth } from 'google-auth-library';
import type { RemotePool } from './config.js';
import { azureIdentity } from './artifacts.js';
import { hostScript, transport, type RunSpec, type Upload } from './launcher.js';
import { lambdaApi, lambdaHeaders } from './feeds.js';

type State = 'missing' | 'queued' | 'running' | 'completed' | 'failed';
export interface Observation {
  state: State;
  id?: string;
  start?: number;
  end?: number;
  error?: string;
  interrupted?: boolean;
}
const google = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
const name = (s: RunSpec) => 'scope-' + (s.executionId ?? s.id);
export class HttpError extends Error {
  constructor(readonly status: number) {
    super('Provider returned HTTP ' + status);
  }
}
async function request<T>(url: string, token: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: {
      authorization: token,
      'content-type': 'application/json',
      'ocp-date': new Date().toUTCString(),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw new HttpError(r.status);
  const text = await r.text();
  return text ? (JSON.parse(text) as T) : ({} as T);
}
export async function kubectl(
  p: Extract<RemotePool, { provider: 'coreweave' }>,
  args: string[],
  stdin?: unknown,
) {
  return new Promise<string>((ok, fail) => {
    const proc = spawn(
      'kubectl',
      ['--context', p.context, '--namespace', p.namespace, '--request-timeout=20s', ...args],
      { stdio: 'pipe', windowsHide: true, timeout: 30000 },
    );
    let output = '',
      err = '';
    proc.stdout.on('data', (d) => {
      output += d;
    });
    proc.stderr.on('data', (d) => {
      err += d;
    });
    proc.once('error', fail);
    proc.stdin.on('error', () => {});
    proc.once('close', (code) =>
      code === 0 ? ok(output) : fail(new HttpError(err.includes('AlreadyExists') ? 409 : 502)),
    );
    proc.stdin.end(stdin === undefined ? undefined : JSON.stringify(stdin));
  });
}
export function kubeJob(p: Extract<RemotePool, { provider: 'coreweave' }>, s: RunSpec, u: Upload) {
  const mount = [{ name: 'output', mountPath: '/output' }];
  const checkpointMount = { name: 'checkpoint', mountPath: '/checkpoint' };
  const checkpoint = s.checkpoint;
  function helper(action: 'restore' | 'watch') {
    return {
      name: 'checkpoint-' + action,
      image: p.uploaderImage,
      volumeMounts: [checkpointMount],
      ...(action === 'watch' ? { restartPolicy: 'Always' } : {}),
      env: [{ name: 'SCOPE_CONFIG', value: JSON.stringify(checkpoint) }],
      ...(action === 'watch' && p.checkpointCredentialsSecret
        ? { envFrom: [{ secretRef: { name: p.checkpointCredentialsSecret } }] }
        : {}),
      command: [
        'python3',
        '-c',
        "import os,sys,zlib,base64;open('/tmp/checkpoint.py','wb').write(zlib.decompress(base64.b64decode(sys.argv[1])));open('/tmp/cp.json','w').write(os.environ['SCOPE_CONFIG']);os.execl(sys.executable,sys.executable,'/tmp/checkpoint.py',sys.argv[2],'/tmp/cp.json','','/tmp/interrupted')",
        transport,
        action,
      ],
    };
  }
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: name(s) },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: s.timeout + p.coldStartSeconds + 300,
      template: {
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          nodeSelector: p.nodeSelector,
          imagePullSecrets: p.imagePullSecret ? [{ name: p.imagePullSecret }] : [],
          securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
          volumes: [
            { name: 'output', emptyDir: { sizeLimit: '4Gi' } },
            ...(checkpoint ? [{ name: 'checkpoint', emptyDir: { sizeLimit: '1Gi' } }] : []),
          ],
          initContainers: [
            ...(checkpoint?.resume ? [helper('restore')] : []),
            ...(checkpoint?.spot ? [helper('watch')] : []),
            {
              name: 'model',
              image: s.image,
              args: s.command,
              volumeMounts: checkpoint ? [...mount, checkpointMount] : mount,
              env: Object.entries({
                ...s.env,
                ...(checkpoint
                  ? {
                      SCOPE_CHECKPOINT_DIR: '/checkpoint',
                      SCOPE_RESUME_FILE: checkpoint.resume ? '/checkpoint/resume.tar.gz' : '',
                    }
                  : {}),
              }).map(([name, value]) => ({ name, value })),
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
              resources: { limits: { 'nvidia.com/gpu': s.cards } },
            },
          ],
          containers: [
            {
              name: 'upload',
              image: p.uploaderImage,
              volumeMounts: mount,
              command: [
                '/bin/sh',
                '-ec',
                'tar -C /output -cf /tmp/out.tar . && curl -fsS --max-time 180 --upload-file /tmp/out.tar "$OUTPUT_URL"',
              ],
              env: [{ name: 'OUTPUT_URL', value: u.archive }],
            },
          ],
        },
      },
    },
  };
}
type Azure = Extract<RemotePool, { provider: 'azure' }>;
async function azure<T>(p: Azure, path: string, method?: string, body?: unknown) {
  const token = await azureIdentity.getToken('https://batch.core.windows.net/.default');
  return request<T>(
    p.endpoint.replace(/\/$/, '') + path + '?api-version=2024-07-01.20.0',
    'Bearer ' + token.token,
    method,
    body,
  );
}
type Gcp = Extract<RemotePool, { provider: 'gcp' }>;
const gcpBase = (p: Gcp) =>
  'https://batch.googleapis.com/v1/projects/' +
  encodeURIComponent(p.project) +
  '/locations/' +
  encodeURIComponent(p.region) +
  '/jobs';
export const gcpToken = async () => 'Bearer ' + (await google.getAccessToken());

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
const lambda = <T>(path: string, method?: string, body?: unknown) =>
  request<T>(lambdaApi + path, lambdaHeaders().authorization, method, body);
export async function launch(p: RemotePool, s: RunSpec, u: Upload): Promise<string> {
  const id = name(s);
  if (p.provider === 'runpod') return launchPod(p, s, u);
  try {
    if (p.provider === 'coreweave') await kubectl(p, ['create', '-f', '-'], kubeJob(p, s, u));
    else if (p.provider === 'gcp') {
      await request(
        gcpBase(p) + '?jobId=' + id + '&requestId=' + (s.executionId ?? s.id),
        await gcpToken(),
        'POST',
        {
          allocationPolicy: {
            serviceAccount: { email: p.serviceAccount },
            location: { allowedLocations: ['regions/' + p.region] },
            instances: [
              {
                policy: {
                  machineType: p.instanceType.split('+')[0],
                  provisioningModel: p.spot ? 'SPOT' : 'STANDARD',
                  bootDisk: { image: p.bootImage },
                  ...(p.accelerator ? { accelerators: [{ type: p.accelerator, count: s.cards }] } : {}),
                },
              },
            ],
          },
          taskGroups: [
            {
              taskCount: '1',
              taskSpec: {
                maxRunDuration: s.timeout + 300 + 's',
                maxRetryCount: 0,
                runnables: [{ script: { text: hostScript(s, u) } }],
              },
            },
          ],
          logsPolicy: { destination: 'CLOUD_LOGGING' },
        },
      );
    } else if (p.provider === 'azure') {
      if ((await azurePoolCapacity(p)) === 'unavailable') throw new HttpError(422);
      // A dedicated per-job Batch job and deterministic task ID survive either POST being replayed.
      try {
        await azure(p, '/jobs', 'POST', { id, poolInfo: { poolId: p.pool } });
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 409)) throw e;
      }
      const script = Buffer.from(hostScript(s, u)).toString('base64');
      await azure(p, '/jobs/' + id + '/tasks', 'POST', {
        id: 'model',
        commandLine: '/bin/bash -c "printf %s $SCOPE_SCRIPT | base64 -d | bash"',
        environmentSettings: [{ name: 'SCOPE_SCRIPT', value: script }],
        constraints: { maxWallClockTime: 'PT' + (s.timeout + 300) + 'S', maxTaskRetryCount: 0 },
        userIdentity: { autoUser: { scope: 'task', elevationLevel: 'admin' } },
      });
    } else {
      const result = await lambda<{ data: { instance_ids: string[] } }>(
        '/instance-operations/launch',
        'POST',
        {
          region_name: p.region,
          instance_type_name: p.instanceType,
          ssh_key_names: [p.sshKey],
          ...(p.image ? { image: { id: p.image } } : {}),
          name: id,
          user_data: hostScript(s, u),
        },
      );
      if (!result.data.instance_ids[0]) throw new Error('Lambda did not return an instance ID');
      return result.data.instance_ids[0];
    }
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 409 && p.provider !== 'lambda')) throw e;
  }
  return id;
}
export async function observe(p: RemotePool, s: RunSpec, remoteId?: string | null): Promise<Observation> {
  const id = name(s);
  try {
    if (p.provider === 'coreweave') {
      const raw = await kubectl(p, ['get', 'job', id, '--ignore-not-found', '-o', 'json']);
      if (!raw.trim()) return { state: 'missing' };
      const pods = JSON.parse(await kubectl(p, ['get', 'pods', '-l', 'job-name=' + id, '-o', 'json'])) as {
        items: {
          status: {
            reason?: string;
            conditions?: { reason?: string; type?: string }[];
            initContainerStatuses?: {
              name?: string;
              state: {
                running?: { startedAt: string };
                terminated?: { startedAt: string; finishedAt: string };
              };
            }[];
          };
        }[];
      };
      const pod =
        pods.items.find((p) => p.status.initContainerStatuses?.some((c) => c.name === 'model')) ??
        pods.items[0];
      const model = pod?.status.initContainerStatuses?.find((c) => c.name === 'model')?.state;
      const evicted = pods.items.some(
        (p) =>
          p.status.reason === 'Evicted' ||
          p.status.conditions?.some(
            (c) => c.type === 'DisruptionTarget' && /Preempt|TerminationByKubelet/i.test(c.reason ?? ''),
          ),
      );
      const st = JSON.parse(raw).status;
      return {
        id,
        interrupted: !st?.succeeded && evicted,
        state: st?.succeeded
          ? 'completed'
          : st?.failed
            ? 'failed'
            : model?.running || model?.terminated
              ? 'running'
              : 'queued',
        start: Date.parse(model?.terminated?.startedAt ?? model?.running?.startedAt ?? ''),
        end: Date.parse(model?.terminated?.finishedAt ?? ''),
      };
    }
    if (p.provider === 'gcp') {
      const job = await request<{
        status?: {
          state?: string;
          statusEvents?: { eventTime: string; description?: string; taskExecution?: { exitCode?: number } }[];
        };
      }>(gcpBase(p) + '/' + id, await gcpToken());
      const st = job.status?.state;
      return {
        id,
        state:
          st === 'SUCCEEDED'
            ? 'completed'
            : st === 'FAILED'
              ? 'failed'
              : st === 'RUNNING'
                ? 'running'
                : 'queued',
        interrupted:
          st === 'FAILED' &&
          job.status?.statusEvents?.some(
            (e) => e.taskExecution?.exitCode === 50001 || /preempt|spot.*reclaim/i.test(e.description ?? ''),
          ),
        error: st === 'FAILED' ? job.status?.statusEvents?.at(-1)?.description : undefined,
      };
    }
    if (p.provider === 'azure') {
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
    }
    if (p.provider === 'runpod') return observePod(id, remoteId);
    type Vm = { id: string; name: string; status: string };
    const vm = remoteId
      ? (await lambda<{ data: Vm }>('/instances/' + remoteId)).data
      : (await lambda<{ data: Vm[] }>('/instances')).data.find((v) => v.name === id);
    if (!vm) return { state: 'missing' };
    return {
      id: vm.id,
      state:
        vm.status === 'active'
          ? 'running'
          : ['terminated', 'terminating', 'unhealthy'].includes(vm.status)
            ? 'failed'
            : 'queued',
    };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { state: 'missing' };
    throw e;
  }
}
export async function release(p: RemotePool, s: RunSpec, remoteId?: string | null) {
  const id = name(s);
  try {
    if (p.provider === 'gcp') await request(gcpBase(p) + '/' + id, await gcpToken(), 'DELETE');
    if (p.provider === 'azure') await azure(p, '/jobs/' + id, 'DELETE');
    if (p.provider === 'coreweave')
      await kubectl(p, ['delete', 'job', id, '--ignore-not-found', '--cascade=foreground', '--wait=false']);
    if (p.provider === 'runpod' && remoteId) await releasePod(remoteId);
    if (p.provider === 'lambda' && remoteId)
      await lambda('/instance-operations/terminate', 'POST', { instance_ids: [remoteId] });
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
}
