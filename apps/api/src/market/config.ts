import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { gpuType } from '@scope/shared';
import { gcpQuoteRegions } from './gcp-machines.js';
import type { AwsProvider } from '../services/aws-provider.js';

export const gpuMemory: Record<string, number> = {
  t4: 16,
  l4: 24,
  a10: 24,
  a10g: 24,
  'a100-40gb': 40,
  'a100-80gb': 80,
  h100: 80,
  h200: 141,
  'p4': 8,
  'v100-16gb': 16,
  'v100-32gb': 32,
  'l40': 48,
  'l40s': 48,
  'b200': 180,
  'b300': 270,
  'gb200': 186,
  'gb300': 279,
  'rtx-pro-4500': 32,
  'rtx-pro-6000': 96,
  gh200: 96,
  'h100-nvl': 94,
  a6000: 48,
  'quadro-rtx-6000': 24,
};
export const awsShapes = {
  'g4dn.12xlarge': ['t4', 4],
  'g4dn.xlarge': ['t4', 1],
  'g6e.xlarge': ['l40s', 1],
  'p3.2xlarge': ['v100-16gb', 1],
  'p3dn.24xlarge': ['v100-32gb', 8],
  'g7.2xlarge': ['rtx-pro-4500', 1],
  'g7e.2xlarge': ['rtx-pro-6000', 1],
  'g5.12xlarge': ['a10g', 4],
  'g5.xlarge': ['a10g', 1],
  'g6.xlarge': ['l4', 1],
  'p4d.24xlarge': ['a100-40gb', 8],
  'p4de.24xlarge': ['a100-80gb', 8],
  'p5.48xlarge': ['h100', 8],
  'p5en.48xlarge': ['h200', 8],
  'p5e.48xlarge': ['h200', 8],
} as const;
const name = z.string().min(1);
const component = z.object({ sku: name, quantity: z.number().positive() });
const base = z.object({
  id: name,
  region: name,
  gpu: gpuType.exclude(['auto']),
  cards: z.number().int().positive(),
  instanceType: name,
  coldStartSeconds: z.number().int().nonnegative(),
  spot: z.boolean().default(false),
  // Pull access (including registry mirrors) is provisioned on each execution pool.
  registries: z.array(name).nonempty(),
  bucket: name,
});
const https = z.string().url().startsWith('https://');
export const remotePool = z.discriminatedUnion('provider', [
  base.extend({
    provider: z.literal('gcp'),
    project: name,
    serviceAccount: name,
    bootImage: name,
    accelerator: name.optional(),
    skuComponents: z.array(component).default([]),
    spotComponents: z.array(component).default([]),
  }),
  base.extend({
    provider: z.literal('azure'),
    endpoint: https,
    pool: name,
    storageAccount: name,
  }),
  base.extend({
    provider: z.literal('coreweave'),
    context: name,
    namespace: name,
    nodeSelector: z.record(z.string(), name).refine((v) => Object.keys(v).length > 0),
    uploaderImage: name,
    checkpointCredentialsSecret:name.optional(),
    imagePullSecret: name.optional(),
    s3Region: name,
  }),
  base.extend({
    provider: z.literal('runpod'),
    s3Region: name,
    modelCommand: z.array(name).nonempty(),
    diskGb: z.number().int().min(1).max(1024).default(20),
    spot: z.literal(false).default(false),
  }),
  base.extend({
    provider: z.literal('lambda'),
    sshKey: name,
    image: name.optional(),
    s3Region: name,
    spot: z.literal(false).default(false),
  }),
]);
const schema = z
  .object({
    gcpRegions: z.array(name).default(gcpQuoteRegions),
    awsRegions: z.array(name).default([]),
    azureRegions: z.array(name).default(['eastus']),
    pools: z.array(remotePool).default([]),
  })
  .superRefine((c, ctx) => {
    if (new Set(c.pools.map((p) => p.id)).size !== c.pools.length)
      ctx.addIssue({ code: 'custom', message: 'Marketplace pool IDs must be unique' });
  });
export type RemotePool = z.output<typeof remotePool>;
export type Market = z.output<typeof schema> & { aws?: AwsProvider };
export function marketplace(aws?: AwsProvider): Market {
  const file = process.env.SCOPE_MARKET_CONFIG_FILE;
  const config = schema.parse(
    file ? JSON.parse(readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, '')) : {},
  );
  return {
    ...config,
    awsRegions: [...new Set([...config.awsRegions, ...(process.env.SCOPE_TRUSTED_PRINCIPAL && process.env.AWS_REGION ? [process.env.AWS_REGION]:[]), ...(aws ? [aws,...aws.additionalRegions].map(a=>a.config.region) : [])])],
    aws,
  };
}
export function registry(image: string) {
  const [host] = image.split('/');
  return image.includes('/') && (host!.includes('.') || host!.includes(':')) ? host! : 'docker.io';
}
export function awsInstance(p: NonNullable<Market['aws']>['config']['pools'][number]) {
  return (
    p.instanceType ??
    Object.entries(awsShapes).find(([, [gpu, cards]]) => gpu === p.gpu && cards === p.cards)?.[0]
  );
}
