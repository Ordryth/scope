import {
  BatchClient,
  DescribeJobQueuesCommand,
  DescribeComputeEnvironmentsCommand,
} from '@aws-sdk/client-batch';
import {
  ECSClient,
  paginateListContainerInstances,
  DescribeContainerInstancesCommand,
} from '@aws-sdk/client-ecs';
import { quotaCheck } from '../services/connections.js';
import { poolInventory, type Database } from '@scope/db';
import { azurePoolCapacity } from './providers/azure.js';
import { gcpToken } from './providers/gcp.js';
import { kubectl } from './providers/coreweave.js';
import { json } from './feeds.js';
import { awsInstance, type Market, type RemotePool } from './config.js';

async function awsCapacity(region: string, queue: string, cards: number, instance?: string, spot = false) {
  const batch = new BatchClient({ region }),
    ecs = new ECSClient({ region });
  try {
    const q = (await batch.send(new DescribeJobQueuesCommand({ jobQueues: [queue] }))).jobQueues?.[0];
    if (q?.state !== 'ENABLED' || q.status !== 'VALID') return 'unavailable';
    const envs = (q.computeEnvironmentOrder ?? []).flatMap((e) =>
      e.computeEnvironment ? [e.computeEnvironment] : [],
    );
    if (!envs.length) return 'unavailable';
    const response = await batch.send(new DescribeComputeEnvironmentsCommand({ computeEnvironments: envs }));
    const enabled = response.computeEnvironments?.filter(
      (e) => e.state === 'ENABLED' && e.status === 'VALID',
    );
    if (!enabled?.length) return 'unavailable';
    for (const e of enabled) {
      const cluster = e.ecsClusterArn;
      if (!cluster) continue;
      for await (const page of paginateListContainerInstances(
        { client: ecs, pageSize: 100 },
        { cluster, status: 'ACTIVE' },
      )) {
        if (!page.containerInstanceArns?.length) continue;
        const hosts = await ecs.send(
          new DescribeContainerInstancesCommand({ cluster, containerInstances: page.containerInstanceArns }),
        );
        if (
          hosts.containerInstances?.some(
            (h) =>
              h.agentConnected &&
              h.remainingResources?.some((r) => r.name === 'GPU' && (r.stringSetValue?.length ?? 0) >= cards),
          )
        )
          return 'available';
      }
    }
    if (instance && !(await quotaCheck(region,instance,spot)).available) return 'unavailable';
    return 'limited'; // Includes scale-to-zero queues that can provision a new node.
  } finally {
    batch.destroy();
    ecs.destroy();
  }
}
export async function coreweaveCapacity(p: Extract<RemotePool, { provider: 'coreweave' }>) {
  const selector = Object.entries(p.nodeSelector)
    .map(([k, v]) => k + '=' + v)
    .join(',');
  const nodes = JSON.parse(await kubectl(p, ['get', 'nodes', '-l', selector, '-o', 'json'])) as {
    items: {
      metadata: { name: string };
      spec: { unschedulable?: boolean };
      status: { allocatable: Record<string, string>; conditions: { type: string; status: string }[] };
    }[];
  };
  if (!nodes.items.some(n => Number(n.status.allocatable['nvidia.com/gpu']) >= p.cards)) return 'unavailable';
  const ready = nodes.items.filter(
    (n) =>
      !n.spec.unschedulable &&
      Number(n.status.allocatable['nvidia.com/gpu']) >= p.cards &&
      n.status.conditions.some((c) => c.type === 'Ready' && c.status === 'True'),
  );
  if (!ready.length) return 'limited';
  const reservations = await kubectl(p, [
    'get',
    'pods',
    '--all-namespaces',
    '--field-selector',
    'status.phase!=Succeeded,status.phase!=Failed',
    '-o',
    'custom-columns=NODE:.spec.nodeName,GPU:.spec.containers[*].resources.limits.nvidia\\.com/gpu,INIT:.spec.initContainers[*].resources.limits.nvidia\\.com/gpu',
    '--no-headers',
  ]);
  const busy = new Set(
    reservations
      .split('\n')
      .filter((line) =>
        line
          .trim()
          .split(/\s+/)
          .slice(1)
          .some((s) => /[1-9]/.test(s)),
      )
      .map((line) => line.trim().split(/\s+/)[0]),
  );
  return ready.some((n) => !busy.has(n.metadata.name)) ? 'available' : 'limited';
}
export async function gcpCapacity(p: Extract<RemotePool, { provider: 'gcp' }>) {
  // Published SKUs can exist in regions that do not offer this machine. Check live zonal listings.
  const root = 'https://compute.googleapis.com/compute/v1/projects/' + encodeURIComponent(p.project);
  const headers = { authorization: await gcpToken() };
  const zones = await json<{ items?: { name: string; status: string }[] }>(
    root + '/zones?fields=items(name,status)',
    { headers },
  );
  const checks = await Promise.all(
    (zones.items ?? [])
      .filter((z) => z.status === 'UP' && z.name.startsWith(p.region + '-'))
      .map(async (z) => {
        const base = root + '/zones/' + z.name;
        const shape = encodeURIComponent(p.instanceType.split('+')[0]!);
        for (const path of [
          '/machineTypes/' + shape,
          ...(p.accelerator ? ['/acceleratorTypes/' + encodeURIComponent(p.accelerator)] : []),
        ]) {
          const res = await fetch(base + path, { headers, signal: AbortSignal.timeout(15000) });
          await res.body?.cancel();
          if (res.status === 404) return false;
          if (!res.ok) throw new Error('GCP zonal inventory returned HTTP ' + res.status);
        }
        return true;
      }),
  );
  return checks.some(Boolean) ? 'unknown' : 'unavailable';
}
export async function refreshInventory(
  db: Database,
  market: Market,
  report: (feed: string, e: unknown) => void,
) {
  async function record(poolId: string, read: () => Promise<string>) {
    try {
      const availability = await read(),
        observedAt = new Date();
      await db.insert(poolInventory).values({ poolId, availability, observedAt }).onConflictDoUpdate({
        target: poolInventory.poolId,
        set: { availability, observedAt },
      });
    } catch (e) {
      report('inventory/' + poolId, e);
    }
  }
  await Promise.all([
    ...(market.aws ? [market.aws, ...market.aws.additionalRegions] : []).flatMap((a) =>
      a.config.pools.map((p) =>
        record(p.queue, () =>
          awsCapacity(a.config.region, p.queue, p.cards, awsInstance(p), !!p.spot),
        ),
      ),
    ),
    ...market.pools
      .filter((p) => p.provider !== 'lambda' && p.provider !== 'runpod')
      .map((p) =>
        record(p.id, () =>
          p.provider === 'azure'
            ? azurePoolCapacity(p)
            : p.provider === 'coreweave'
              ? coreweaveCapacity(p)
              : gcpCapacity(p),
        ),
      ),
  ]);
}
