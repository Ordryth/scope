import { describe, expect, test } from 'vitest';
import { AwsProvider, meteredMs, scopeState } from '../dist/services/aws-provider.js';

const config = {
  region: 'us-east-1', registry: 'ecr.example', bucket: 'outputs', logGroup: '/scope/test',
  callbackEndpoint: 'https://example.org/v1/batch-completions', callbackQueue: 'https://example.org/q',
  pools: [{ gpu: 'a10g', cards: 1, vram: 24, queue: 'queue', definition: 'definition', dispatch: 'dispatch', hourlyMicros: 1006000 }],
};
const dep = { id: 'deployment', orgId: 'tenant', gpuType: 'auto', minVramGb: 12,
  gpuCount: 1, timeoutSeconds: 15, containerImage: 'team/model', envVars: { NAME: 'demo' } };

describe('AWS Batch provider', () => {
  test('maps every Batch lifecycle state', () => {
    expect(['SUBMITTED','PENDING','RUNNABLE','STARTING','RUNNING','SUCCEEDED','FAILED'].map(scopeState))
      .toEqual(['queued','queued','queued','queued','running','completed','failed']);
  });
  test('meters active attempts and all assigned GPUs across retries', () => {
    expect(meteredMs({ startedAt: 100, stoppedAt: 2000, attempts: [
      { startedAt: 100, stoppedAt: 400 }, { startedAt: 1200, stoppedAt: 2000 },
    ] }, 2)).toBe(2200n);
    expect(meteredMs({ stoppedAt: 123 }, 1)).toBe(0n);
    expect(meteredMs({ startedAt: 100, stoppedAt: 500 }, 2)).toBe(800n);
  });
  test('takes a durable deployment snapshot and translates priority and timeouts', () => {
    const aws = new AwsProvider(config);
    try {
      const run = aws.prepare('id',dep,{ x: 1 },1);
      expect(run.hourlyMicros).toBe(1006000);
      expect(run.request.SchedulingPriorityOverride).toBe(99);
      expect(run.request.Timeout.AttemptDurationSeconds).toBe(60);
      expect(run.request.ContainerOverrides.ResourceRequirements).toEqual([{Type:'GPU', Value:'1'}]);
      const env = Object.fromEntries(run.request.ContainerOverrides.Environment.map(v=>[v.Name,v.Value]));
      expect(JSON.parse(env.SCOPE_DEPLOYMENT).timeoutSeconds).toBe(15);
      expect(env.SCOPE_CALLBACK_TOKEN).toBe(run.callbackToken);
      expect(() => aws.prepare('id',dep,{ x: 'x'.repeat(25000) },10)).toThrow(/24 KiB/);
      for (const change of [{gpuCount:2},{minVramGb:40},{gpuType:'a100-80gb'}]) {
        expect(() => aws.selectPool({...dep,...change})).toThrow(/No configured AWS queue/);
      }
    } finally { aws.close(); }
  });
});
