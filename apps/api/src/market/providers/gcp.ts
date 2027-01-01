import { GoogleAuth } from 'google-auth-library';
import type { RemotePool } from '../config.js';
import { request, resourceName, type Executor } from './contract.js';
import { bootstrap } from './bootstrap.js';

const google = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
type Gcp = Extract<RemotePool, { provider: 'gcp' }>;
const gcpBase = (p: Gcp) =>
  'https://batch.googleapis.com/v1/projects/' +
  encodeURIComponent(p.project) +
  '/locations/' +
  encodeURIComponent(p.region) +
  '/jobs';
export const gcpToken = async () => 'Bearer ' + (await google.getAccessToken());

export function gcpExecutor(p: Gcp): Executor {
  return {
    async launch(s, u, desktop) {
      const id = resourceName(s);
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
                  bootDisk: { image: p.bootImage, ...(desktop && { sizeGb: String(desktop.diskGb) }) },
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
                runnables: [{ script: { text: bootstrap(s, u, desktop) } }],
              },
            },
          ],
          logsPolicy: { destination: 'CLOUD_LOGGING' },
        },
      );
      return id;
    },
    async observe(s) {
      const id = resourceName(s);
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
    },
    async release(s) {
      await request(gcpBase(p) + '/' + resourceName(s), await gcpToken(), 'DELETE');
    },
  };
}
