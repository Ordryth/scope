import { z } from 'zod';

export const desktopProviders = ['aws', 'lambda', 'gcp', 'azure', 'coreweave'] as const;
export const templateId = z.enum(['base', 'ai-art', '3d', 'ml', 'video']);
export const active = ['pending', 'provisioning', 'starting', 'running', 'stopping'] as const;
export const startDesktop = z
  .object({
    connectionId: z.string().uuid(),
    gpuType: z.string().min(1).max(80),
    instanceType: z.string().max(160).optional(),
    templateId: templateId.default('base'),
    autoStopAfterMinutes: z.number().int().min(1).max(240).default(60),
    maxHours: z.number().int().min(1).max(24).default(4),
    maxHourlyUsd: z.number().positive().optional(),
  })
  .strict();
export function totals(start: Date | null, stop: Date | null, hourlyUsd: string, now = Date.now()) {
  const runtimeSeconds = start
    ? Math.max(0, Math.floor(((stop?.getTime() ?? now) - start.getTime()) / 1000))
    : 0;
  return {
    runtimeSeconds,
    estimatedTotalCost: Number(((runtimeSeconds * Number(hourlyUsd)) / 3600).toFixed(6)),
  };
}

const images = z.partialRecord(
  templateId,
  z
    .string()
    .max(512)
    .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/),
);
export const desktopConfig = z.object({ images, diskGb: z.number().int().positive() });

export const officialDesktopImage = /^ghcr\.io\/ordryth\/scope-desktop@sha256:[a-f0-9]{64}$/;
