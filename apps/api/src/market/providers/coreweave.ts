import { spawn } from 'node:child_process';
import type { RemotePool } from '../config.js';
import { desktopKubeJob } from '../desktop-runtime.js';
import { transport, type RunSpec, type Upload } from '../launcher.js';
import { HttpError, resourceName, type Executor, type Observation } from './contract.js';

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
      code === 0 ? ok(output) : fail(err.includes('(AlreadyExists)') ? new HttpError(409, 'AlreadyExists') : new HttpError(502)),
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
    metadata: { name: resourceName(s) },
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

interface ContainerStatus {
  name?: string;
  state: {
    running?: { startedAt: string };
    terminated?: { startedAt: string; finishedAt: string };
  };
}
interface Pod {
  status: {
    reason?: string;
    conditions?: { reason?: string; type?: string }[];
    initContainerStatuses?: ContainerStatus[];
    containerStatuses?: ContainerStatus[];
  };
}

export function observeKubeJob(id: string, status: { succeeded?: number; failed?: number } | undefined, pods: Pod[], desktop = false) {
  const model = pods.flatMap(({ status }) =>
    (desktop ? status.containerStatuses : status.initContainerStatuses) ?? [],
  ).find(c => c.name === 'model')?.state;
  const evicted = pods.some(({ status }) => status.reason === 'Evicted' || status.conditions?.some(
    c => c.type === 'DisruptionTarget' && /Preempt|TerminationByKubelet/i.test(c.reason ?? ''),
  ));
  const state = status?.succeeded ? 'completed' : status?.failed ? 'failed'
    : model?.running || model?.terminated ? 'running' : 'queued';
  return {
    id, state, interrupted: !status?.succeeded && evicted,
    start: Date.parse(model?.terminated?.startedAt ?? model?.running?.startedAt ?? ''),
    end: Date.parse(model?.terminated?.finishedAt ?? ''),
  } satisfies Observation;
}

export function coreweaveExecutor(p: Extract<RemotePool, { provider: 'coreweave' }>): Executor {
  return {
    async launch(s, u, desktop) {
      const job = desktop ? desktopKubeJob(p, s, desktop.diskGb) : kubeJob(p, s, u);
      await kubectl(p, ['create', '-f', '-'], job);
      return resourceName(s);
    },
    async observe(s, _remoteId, desktop) {
      const id = resourceName(s);
      const raw = await kubectl(p, ['get', 'job', id, '--ignore-not-found', '-o', 'json']);
      if (!raw.trim()) return { state: 'missing' };
      const pods: { items: Pod[] } = JSON.parse(await kubectl(p, ['get', 'pods', '-l', 'job-name=' + id, '-o', 'json']));
      return observeKubeJob(id, JSON.parse(raw).status, pods.items, desktop);
    },
    async release(s) {
      await kubectl(p, ['delete', 'job', resourceName(s), '--ignore-not-found', '--cascade=foreground', '--wait=false']);
    },
  };
}
