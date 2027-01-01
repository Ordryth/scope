import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { expect, test } from 'vitest';
import { batchDesktop } from '../dist/services/desktop-lifecycle.js';
import { desktopKubeJob, desktopScript } from '../dist/market/desktop-runtime.js';

const id = randomUUID(),
  org = randomUUID(),
  image = 'example.org/desktop@sha256:' + 'a'.repeat(64);
const s = {
  id,
  org,
  image,
  env: {
    SCOPE_DESKTOP_SIGNAL: 'https://scope.example.org/v1/signal',
    SCOPE_DESKTOP_TOKEN: 'private-fixture',
    SCOPE_IDLE_MINUTES: '30',
    SCOPE_EXPIRES_AT: '2000000000',
  },
  gpu: 'l4',
  cards: 2,
  timeout: 3600,
};

test('AWS dispatch locks the queue, GPU count and deadline and uses one provider attempt', () => {
  const pool = {
    queue: 'queue',
    dispatch: 'state-machine',
    definition: 'definition',
    gpu: 'l4',
    cards: 2,
    vram: 24,
    hourlyMicros: 1000000,
  };
  const config = {
    region: 'us-east-1',
    registry: 'registry',
    bucket: 'bucket',
    logGroup: 'logs',
    callbackQueue: 'https://example.org/queue',
    callbackEndpoint: 'https://example.org/callback',
    pools: [pool],
  };
  const createdAt = new Date();
  const job = batchDesktop({
    id,
    orgId: org,
    gpuType: 'l4',
    cards: 2,
    idleMinutes: 30,
    createdAt,
    expiresAt: new Date(+createdAt + 3600000),
    plan: { image, origin: 'https://scope.example.org', token: 'fixture', aws: { ...pool, config } },
  });
  expect(job.request).toMatchObject({
    JobName: 'scope-' + id,
    JobQueue: 'queue',
    JobDefinition: 'definition',
    RetryStrategy: { Attempts: 1 },
    Timeout: { AttemptDurationSeconds: 3600 },
    ContainerOverrides: { ResourceRequirements: [{ Type: 'GPU', Value: '2' }] },
  });
  expect(job.request.ContainerOverrides.Environment).toContainEqual({
    Name: 'SCOPE_DESKTOP_IMAGE',
    Value: image,
  });
});

test('VM bootstraps expose only the trusted companion to signaling and use isolated desktop devices', () => {
  const code = desktopScript({ ...s, env: { ...s.env, UNRELATED: 'must-not-propagate' } });
  const chunks = [...code.matchAll(/b64decode\('([^']+)'\)/g)].map((m) =>
    Buffer.from(m[1], 'base64').toString('utf8'),
  );
  const env = JSON.parse(chunks[0]);
  expect(env.SCOPE_DESKTOP_IMAGE).toBe(image);
  expect(env.UNRELATED).toBeUndefined();
  expect(chunks[1]).toContain('--network none');
  expect(chunks[1]).toContain('--volumes-from "$name:ro"');
});
test('CoreWeave mounts the workspace and socket for the peer without giving the desktop a provider identity or signaling credential', () => {
  const job = desktopKubeJob({ nodeSelector: { gpu: 'l4' }, imagePullSecret: 'pull' }, s, 100);
  const pod = job.spec.template.spec;
  expect(pod.automountServiceAccountToken).toBe(false);
  expect(pod.nodeSelector).toEqual({ gpu: 'l4' });
  expect(job.spec.activeDeadlineSeconds).toBe(3600);
  expect(pod.containers[0].env.map((e) => e.name)).not.toContain('SCOPE_DESKTOP_TOKEN');
  expect(pod.initContainers[0].volumeMounts.every((v) => v.readOnly)).toBe(true);
  expect(pod.containers[0].resources.limits['nvidia.com/gpu']).toBe(2);
});
