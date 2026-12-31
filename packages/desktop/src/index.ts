import { z } from 'zod';

export const desktopProviders = ['aws', 'lambda', 'gcp', 'azure', 'coreweave'] as const;
export const templateId = z.enum(['base', 'ai-art', '3d', 'ml', 'video']);
export const active = ['pending', 'provisioning', 'starting', 'running', 'stopping'] as const;
export const offer = z
  .object({
    gpuType: z.string().min(1).max(80),
    instanceType: z.string().min(1).max(160),
    cards: z.number().int().min(1).max(256),
    vramGb: z.number().int().positive().max(2048),
    diskGb: z.number().int().positive(),
    hourlyUsd: z.number().positive().max(10000),
    templates: z.array(templateId).min(1).max(5),
  })
  .strict();
export const desktopOffers = z
  .array(offer)
  .max(64)
  .refine(
    (rows) => new Set(rows.map((r) => r.instanceType)).size === rows.length,
    'Instance types must be unique per gateway',
  );
export const gatewayOrigin = z
  .string()
  .url()
  .max(512)
  .refine((raw) => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return (
      url.origin === raw &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    );
  }, 'Enter an HTTPS origin or a loopback HTTP origin');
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
