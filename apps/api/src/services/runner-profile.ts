import { desktopConfig } from '@scope/desktop';
import { ApiError, cloudProvider, gpuType } from '@scope/shared';
import { z } from 'zod';
import type { Connection } from './connections.js';

export const runnerProviders = cloudProvider.exclude(['aws']);
export const sshProviders = z.enum(['lambda', 'gcp', 'azure']);
const imageDigest = z.string().max(512).regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/);
export const runnerProfile = z.object({
  provider: runnerProviders, region: z.string().min(1).max(80),
  instanceType: z.string().min(1).max(160), gpu: gpuType.exclude(['auto']),
  cards: z.number().int().min(1).max(128), vram: z.number().positive().max(4096),
  hourlyMicros: z.number().int().positive().max(1000000000),
  desktop: desktopConfig.optional(),
  workstation: z.object({ diskGb: z.number().int().min(50).max(2048) }).optional(),
  firstJobImage: imageDigest.optional(),
  trustedImages: z.array(imageDigest).min(1).max(100),
}).strict();

export function runnerOnline(c: Connection) {
  return !!c.testedAt && Date.now() - c.testedAt.getTime() < 120000;
}

export function hasApprovedExample(profile: z.infer<typeof runnerProfile>) {
  return !profile.firstJobImage || profile.trustedImages.includes(profile.firstJobImage);
}

export function verifiedProfile(c: Connection) {
  if (c.status !== 'verified' || !runnerOnline(c))
    throw new ApiError('CONFLICT', 'The provider runner is offline or unverified. Start it and test the connection.');
  const parsed = runnerProfile.strip().safeParse(c.runnerProfile);
  if (!parsed.success || parsed.data.provider !== c.provider || parsed.data.region !== c.region)
    throw new ApiError('CONFLICT', 'The runner profile does not match this connection. Check its pairing and pool configuration.');
  return parsed.data;
}
