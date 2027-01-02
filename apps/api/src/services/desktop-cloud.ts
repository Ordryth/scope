import { randomBytes, createHash, createHmac } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '@scope/shared';
import { desktopConfig, officialDesktopImage, templateId } from '@scope/desktop';
import { awsInstance } from '../market/config.js';
import { executorConfig, type Connection } from './connections.js';
import { runnerOnline, runnerProfile } from './runner-profile.js';
import { configSchema } from './aws-provider.js';

export const digest = (token: string) => createHash('sha256').update(token).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export const launchPlan = z.object({
  image: z.string(),
  token: z.string(),
  origin: z.string().url(),
  aws: z
    .object({ config: configSchema, queue: z.string(), definition: z.string(), dispatch: z.string() })
    .optional(),
});
export function viewerConfig() {
  const origin = process.env.SCOPE_PUBLIC_ORIGIN;
  const turn = process.env.SCOPE_DESKTOP_TURN_URL;
  const key = process.env.SCOPE_DESKTOP_TURN_SECRET;
  if (
    !origin ||
    new URL(origin).protocol !== 'https:' ||
    !turn ||
    !/^turns?:[\w.-]+:\d+(\?transport=(tcp|udp))?$/.test(turn) ||
    !key ||
    key.length < 32
  )
    throw new ApiError('CONFLICT', 'The SCOPE operator must configure HTTPS and TURN for browser desktops.');
  return { origin: new URL(origin).origin, turn, key };
}
export function iceServer(id: string, expires: Date) {
  const { turn, key } = viewerConfig();
  const username = Math.ceil(expires.getTime() / 1000) + ':' + id;
  return { urls: turn, username, credential: createHmac('sha256', key).update(username).digest('base64') };
}
export async function inspectConnection(c: Connection) {
  const aws = c.provider === 'aws' ? await executorConfig(c) : undefined;
  const runner = !aws && runnerOnline(c) ? runnerProfile.strip().safeParse(c.runnerProfile).data : undefined;
  const config = aws?.desktop ?? runner?.desktop;
  // An installation can publish one template catalog for every workspace. Older
  // workers opt into the official repository by declaring desktop capability.
  const release = desktopConfig.shape.images.parse(JSON.parse(process.env.SCOPE_DESKTOP_IMAGES ?? '{}'));
  const catalog = {
    ...Object.fromEntries(Object.entries(release).filter(([, image]) => officialDesktopImage.test(image))),
    ...config?.images,
  };
  if (runner && (runner.provider !== c.provider || runner.region !== c.region))
    throw new ApiError('CONFLICT', 'Verify the provider and region for this connection.');
  const templates = templateId.options.filter((t) => catalog[t]);

  const pools = aws
    ? aws.pools.filter((p) => !p.spot).map((p) => ({ ...p, instanceType: awsInstance(p) }))
    : runner
      ? [runner]
      : [];
  if (!pools.length)
    throw new ApiError('CONFLICT', 'Test the cloud connection and check that its on-demand pool is online.');
  return pools.flatMap((p) =>
    p.instanceType
      ? [
          {
            gpuType: p.gpu,
            cards: p.cards,
            vramGb: p.vram,
            instanceType: p.instanceType,
            hourlyUsd: (p.cards * p.hourlyMicros) / 1e6,
            diskGb: config?.diskGb ?? (aws ? 100 : 0),
            templates: config ? templates : [],
            connectionId: c.id,
            name: c.name,
            provider: c.provider,
            region: c.region,
            images: catalog,
            aws:
              aws && 'dispatch' in p
                ? { config: aws, dispatch: p.dispatch, definition: p.definition, queue: p.queue }
                : undefined,
          },
        ]
      : [],
  );
}
export type InspectConnection = typeof inspectConnection;
