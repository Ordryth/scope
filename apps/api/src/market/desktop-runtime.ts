import { existsSync, readFileSync } from 'node:fs';
import type { RunSpec } from './launcher.js';
import type { RemotePool } from './config.js';

const compiled = new URL('./desktop.sh', import.meta.url);
const script = () =>
  readFileSync(
    existsSync(compiled) ? compiled : new URL('../../../worker/gpu/desktop.sh', import.meta.url),
    'utf8',
  );
export function desktopScript(s: RunSpec) {
  const { SCOPE_DESKTOP_SIGNAL, SCOPE_DESKTOP_TOKEN, SCOPE_EXPIRES_AT, SCOPE_IDLE_MINUTES } = s.env;
  const env = {
    SCOPE_DESKTOP_SIGNAL,
    SCOPE_DESKTOP_TOKEN,
    SCOPE_EXPIRES_AT,
    SCOPE_IDLE_MINUTES,
    SCOPE_DESKTOP_ID: s.id,
    SCOPE_DESKTOP_IMAGE: s.image,
    SCOPE_GPU_COUNT: String(s.cards),
  };
  const encoded = Buffer.from(JSON.stringify(env)).toString('base64');
  return `#!/bin/bash
exec python3 - <<'PY'
import base64,json,os
os.environ.update(json.loads(base64.b64decode('${encoded}')))
os.execv('/bin/bash',['bash','-c',base64.b64decode('${Buffer.from(script()).toString('base64')}').decode()])
PY`;
}
export function desktopKubeJob(
  p: Extract<RemotePool, { provider: 'coreweave' }>,
  s: RunSpec,
  diskGb: number,
) {
  const mounts = [
    { name: 'socket', mountPath: '/home/desktop/.scope' },
    { name: 'files', mountPath: '/home/desktop/Workspace' },
  ];
  const env = Object.entries(s.env).map(([name, value]) => ({ name, value }));
  const securityContext = { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: 'scope-' + s.id },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: s.timeout,
      template: {
        metadata: { labels: { 'scope-desktop': 'true' } },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          nodeSelector: p.nodeSelector,
          imagePullSecrets: p.imagePullSecret ? [{ name: p.imagePullSecret }] : [],
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 10001,
            fsGroup: 10001,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          volumes: [
            { name: 'socket', emptyDir: {} },
            { name: 'files', emptyDir: { sizeLimit: diskGb + 'Gi' } },
          ],
          initContainers: [
            {
              name: 'peer',
              image: s.image,
              restartPolicy: 'Always',
              command: ['/opt/desktop-peer/bin/python', '/opt/scope/peer.py'],
              env,
              securityContext,
              volumeMounts: mounts.map((m) => ({ ...m, readOnly: true })),
            },
          ],
          containers: [
            {
              name: 'model',
              image: s.image,
              securityContext,
              env: env.filter((e) => ['SCOPE_EXPIRES_AT', 'SCOPE_IDLE_MINUTES'].includes(e.name)),
              resources: {
                limits: { 'nvidia.com/gpu': s.cards },
                requests: { 'ephemeral-storage': diskGb + 'Gi' },
              },
              volumeMounts: mounts,
            },
          ],
        },
      },
    },
  };
}
