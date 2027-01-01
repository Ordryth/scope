import { ApiError } from '@scope/shared';
import { HttpError } from '../market/providers/contract.js';
import { podCatalog, requestRunpod } from '../market/providers/runpod.js';
import { workstationImage, workstationScript } from './runpod-workstation.js';
import { decryptCredential, encryptCredential } from './credential-encryption.js';

const image = 'runpod/pytorch:2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04';
const minCudaVersion = '12.4';
export const runpodKeyContext = (userId: string) => 'runpod-key:' + userId;

function encryptionKey() {
  const key = process.env.SCOPE_RUNPOD_ENCRYPTION_KEY;
  if (!key || !/^[a-f0-9]{64}$/i.test(key))
    throw new ApiError('SERVICE_UNAVAILABLE', 'Runpod sessions require a configured encryption key.');
  return Buffer.from(key, 'hex');
}

export function encryptRunpod(value: string, context: string) {
  return encryptCredential(value, context, encryptionKey());
}

export function decryptRunpod(value: string, context: string) {
  return decryptCredential(value, context, encryptionKey());
}

export type SshEndpoint = { host: string; port: number; username: string };
type Pod = {
  id: string;
  name: string;
  status: string;
  cost?: number;
  startedAt?: string | null;
  runtime?: { uptime?: number } | null;
  ssh?: { direct: SshEndpoint | null; proxy: SshEndpoint | null };
};

export const podName = (id: string) => 'scope-notebook-' + id;

async function* podPages(token: string) {
  let cursor: string | null = null;
  do {
    const page: { pods: Pod[]; pagination: { nextCursor: string | null } } = await requestRunpod(token,
      '/pods?limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
    yield page.pods;
    if (page.pagination.nextCursor && page.pagination.nextCursor === cursor) throw Error('Runpod pagination did not advance');
    cursor = page.pagination.nextCursor;
  } while (cursor);
}

export const runpod = {
  async verify(token: string) {
    await requestRunpod(token, '/pods?limit=1');
  },
  async gpus(token: string) {
    const gpus = await podCatalog(1, token, minCudaVersion);
    return gpus.flatMap(gpu => {
      const hourlyUsd = gpu.price?.secure;
      if (gpu.manufacturer !== 'NVIDIA' || typeof hourlyUsd !== 'number' || !Number.isFinite(hourlyUsd) || hourlyUsd <= 0) return [];
      return [{
        id: gpu.id,
        name: gpu.name,
        vramGb: gpu.memory,
        hourlyUsd,
        pricePerSecond: hourlyUsd / 3600,
        locations: gpu.dataCenters ?? [],
        available: (gpu.maxCount?.secure ?? 0) >= 1 && !!gpu.dataCenters?.some(
          dc => ['HIGH', 'MEDIUM', 'LOW'].includes(dc.availability),
        ),
      }];
    }).sort((a, b) => a.hourlyUsd - b.hourlyUsd);
  },
  async create(token: string, id: string, gpuId: string, password: string, location?: string, desktopPassword?: string) {
    const pod = await requestRunpod<Pod>(token, '/pods', 'POST', {
      name: podName(id),
      image: desktopPassword ? workstationImage : image,
      cloud: 'SECURE',
      gpu: { id: gpuId, count: 1, minCudaVersion },
      ...(location && { dataCenterIds: [location] }),
      disk: desktopPassword ? 50 : 20,
      ports: desktopPassword ? ['22/tcp', '8888/http', '6080/http'] : ['22/tcp', '8888/http'],
      startSsh: true,
      startJupyter: !desktopPassword,
      ...(desktopPassword && { entrypoint: ['/bin/bash', '-lc'], cmd: [workstationScript] }),
      env: {
        JUPYTER_PASSWORD: password,
        ...(desktopPassword && { SCOPE_VNC_PASSWORD: desktopPassword }),
      },
    }, id);
    if (!validPod(pod, id)) throw Error('Missing Runpod deployment information');
    return pod;
  },
  async get(token: string, sessionId: string, remoteId?: string | null) {
    try {
      if (remoteId) {
        const pod = await requestRunpod<Pod>(token, '/pods/' + encodeURIComponent(remoteId));
        if (pod.id !== remoteId || !validPod(pod, sessionId)) throw Error('Unexpected Runpod pod');
        return pod;
      }
      for await (const pods of podPages(token)) {
        const pod = pods.find(pod => validPod(pod, sessionId));
        if (pod) return pod;
      }
    } catch (error) {
      if (!(remoteId && error instanceof HttpError && error.status === 404)) throw error;
    }
  },
  async inventory(token: string) {
    const rows: { id: string; sessionId: string }[] = [];
    for await (const pods of podPages(token)) {
      for (const pod of pods) {
        const sessionId = /^scope-notebook-([a-f0-9-]+)$/.exec(pod.name)?.[1];
        if (sessionId && /^[a-z0-9]+$/i.test(pod.id)) rows.push({ id: pod.id, sessionId });
      }
    }
    return rows;
  },
  async terminate(token: string, remoteId: string) {
    try {
      await requestRunpod(token, '/pods/' + encodeURIComponent(remoteId), 'DELETE');
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
    }
  },
};

function validPod(pod: Pod, sessionId: string) {
  return /^[A-Za-z0-9]+$/.test(pod.id ?? '') && pod.name === podName(sessionId);
}
