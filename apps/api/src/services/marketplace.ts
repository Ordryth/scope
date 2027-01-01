import { createHash } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { awsNotebookConnections, cloudConnections, desktopTemplates, providerConnections, runpodConnections, type Database } from '@scope/db';
import { desktopProviders, templateId } from '@scope/desktop';
import { cloudProvider } from '@scope/shared';
import { z } from 'zod';
import { gpuName } from '../market/feeds.js';
import { awsNotebooks } from './aws-notebooks.js';
import { inspectConnection, viewerConfig } from './desktop-cloud.js';
import { runnerOnline, runnerProfile, sshProviders } from './runner-profile.js';
import { decryptRunpod, runpod, runpodKeyContext } from './runpod-client.js';
import { accessMode, awsAccessModes } from './remote-access.js';
import { decryptCredential } from './credential-encryption.js';
import { providerCatalog, providerCredentialContext, providerEncryptionKey, providerInput } from './provider-catalog.js';

const availability = z.enum(['available', 'limited', 'sold-out', 'unknown']);
export const marketplaceProvider = z.union([cloudProvider, z.literal('vast')]);
export const quoteSchema = z.object({
  id: z.string(),
  provider: marketplaceProvider,
  region: z.string(),
  gpu: z.string(),
  instanceType: z.string(),
  vramGb: z.number().positive(),
  cards: z.number().int().positive(),
  hourlyUsd: z.number().positive(),
  availability,
  note: z.string().optional(),
  launch: z.enum(['runpod', 'aws', 'desktop', 'workstation']).nullable(),
  template: templateId.optional(),
  jobSetup: z.boolean().optional(),
  accessModes: z.array(accessMode).optional(),
  diskGb: z.number().positive().optional(),
});
export type Quote = z.infer<typeof quoteSchema>;
type Source = {
  id: string; version: string; provider: z.infer<typeof marketplaceProvider>;
  connectionId: string; name: string; load: () => Promise<Quote[]>;
};
type QuoteInput = Omit<Quote, 'id' | 'provider'>;

function source(provider: Source['provider'], connectionId: string, kind: string, version: string,
  name: string, load: () => Promise<QuoteInput[]>): Source {
  const id = kind + ':' + connectionId;
  return {
    id, version: 'ssh-first:' + version, provider, connectionId, name,
    async load() {
      const entries = (await load()).map(quote => ({
        ...quote, provider,
        id: createHash('sha256').update(JSON.stringify([id, quote.region, quote.gpu, quote.instanceType,
          quote.cards, quote.vramGb])).digest('hex'),
      }));
      return [...new Map(z.array(quoteSchema).parse(entries).map(quote => [quote.id, quote])).values()];
    },
  };
}

export async function marketplaceSources(db: Database, user: { id: string; orgId: string }) {
  const [[pod], [aws], connections, templates, direct] = await Promise.all([
    db.select().from(runpodConnections).where(eq(runpodConnections.orgId, user.orgId)).orderBy(asc(runpodConnections.id)).limit(1),
    db.select().from(awsNotebookConnections).where(eq(awsNotebookConnections.orgId, user.orgId)).orderBy(asc(awsNotebookConnections.id)).limit(1),
    db.select().from(cloudConnections).where(and(eq(cloudConnections.orgId, user.orgId),
      eq(cloudConnections.status, 'verified'), isNull(cloudConnections.removedAt))),
    db.select().from(desktopTemplates),
    db.select().from(providerConnections).where(eq(providerConnections.orgId, user.orgId)),
  ]);
  const sources: Source[] = [];
  if (pod) sources.push(source('runpod', pod.id, 'notebook', pod.verifiedAt.toISOString(), 'Runpod Secure Cloud', async () => {
    const token = decryptRunpod(pod.encryptedKey, runpodKeyContext(pod.userId));
    const gpus = await runpod.gpus(token);
    return gpus.flatMap(gpu => (gpu.locations.length ? gpu.locations : [{ id: 'Secure Cloud', availability: 'NONE' }])
      .map(location => {
        const ready = gpu.available && ['HIGH', 'MEDIUM', 'LOW'].includes(location.availability);
        return {
          region: location.id, gpu: gpu.name, instanceType: gpu.id, vramGb: gpu.vramGb,
          cards: 1, hourlyUsd: gpu.hourlyUsd,
          availability: ready ? location.availability === 'LOW' ? 'limited' : 'available' : 'sold-out',
          launch: ready ? 'runpod' : null,
          accessModes: ready ? accessMode.options : [],
          diskGb: 50,
        };
      }));
  }));
  if (aws) sources.push(source('aws', aws.id, 'notebook', 'aws-catalog-v2:' + aws.verifiedAt.toISOString(), 'AWS notebooks', async () => {
    const { gpus } = await awsNotebooks.catalog(aws);
    return gpus.filter(gpu => gpu.vramGb > 0).map(gpu => ({
      region: gpu.region, gpu: gpu.name, instanceType: gpu.id, cards: gpu.cards, vramGb: gpu.vramGb / gpu.cards,
      hourlyUsd: gpu.hourlyUsd, availability: gpu.available ? 'available' : 'sold-out',
      note: gpu.unavailable ?? 'Quota eligible. Capacity is checked at launch.',
      launch: gpu.available ? 'aws' : null,
      accessModes: gpu.available ? [...awsAccessModes(aws)] : [],
      diskGb: 110,
    }));
  }));
  for (const c of direct) {
    const version = createHash('sha256').update(c.encryptedCredentials).digest('hex');
    sources.push(source(c.provider, c.id, 'provider', version, c.name, async () => {
      const credential = decryptCredential(c.encryptedCredentials, providerCredentialContext(c.orgId, c.provider),
        providerEncryptionKey());
      const input = providerInput.parse(JSON.parse(credential));
      return (await providerCatalog(db, input)).quotes;
    }));
  }
  let viewer = false;
  try { viewerConfig(); viewer = true; } catch { /* Desktop viewing is optional for a workspace. */ }
  for (const connection of connections) {
    const provider = cloudProvider.safeParse(connection.provider);
    if (!provider.success) continue;
    const profile = runnerProfile.strip().safeParse(connection.runnerProfile).data;
    const online = provider.data === 'aws' || runnerOnline(connection);
    const version = JSON.stringify([connection.account, connection.roleArn, connection.region, profile, online, viewer,
      templates.map(t => [t.id, t.minVramGb, t.minDiskGb]).sort()]);
    if (profile?.workstation && profile.provider === connection.provider && profile.region === connection.region &&
        sshProviders.safeParse(connection.provider).success) {
      sources.push(source(provider.data, connection.id, 'workstation', createHash('sha256').update(version).digest('hex'),
        connection.name + ' SSH', async () => [{
          gpu: profile.gpu, region: profile.region, instanceType: profile.instanceType, cards: profile.cards,
          vramGb: profile.vram, hourlyUsd: profile.hourlyMicros * profile.cards / 1e6,
          diskGb: profile.workstation!.diskGb, availability: online ? 'limited' : 'sold-out',
          note: online ? 'Dedicated VM with SSH. Capacity is checked at launch.' : 'The provider runner is offline.',
          launch: online ? 'workstation' : null, accessModes: online ? ['ssh'] : [],
        }]));
    }
    sources.push(source(provider.data, connection.id, 'pool', createHash('sha256').update(version).digest('hex'),
      connection.name, async () => {
        if (online && desktopProviders.some(provider => provider === connection.provider)) {
          return (await inspectConnection(connection)).map(pool => {
            const template = pool.templates.find(id => templates.some(t => t.id === id &&
              pool.vramGb >= t.minVramGb && pool.diskGb >= t.minDiskGb));
            const launch = viewer && template ? 'desktop' : null;
            return {
              gpu: pool.gpuType, region: pool.region, instanceType: pool.instanceType, cards: pool.cards,
              vramGb: pool.vramGb, hourlyUsd: pool.hourlyUsd, availability: launch ? 'limited' : 'unknown',
              note: launch ? 'Runner online. Capacity is checked at launch.' : 'Desktop access is not configured for this pool.',
              launch, template, jobSetup: !launch,
              accessModes: launch && template === 'base' ? ['desktop'] : [],
              diskGb: pool.diskGb || undefined,
            };
          });
        }
        if (!profile || profile.provider !== connection.provider || profile.region !== connection.region) return [];
        return [{
          gpu: profile.gpu, region: profile.region, instanceType: profile.instanceType, cards: profile.cards,
          vramGb: profile.vram, hourlyUsd: profile.cards * profile.hourlyMicros / 1e6,
          availability: online ? 'unknown' : 'sold-out', launch: null,
          jobSetup: online,
          note: online ? 'This runner accepts GPU jobs.' : 'The provider runner is offline.',
        }];
      }));
  }
  return sources;
}

type ListedQuote = Quote & { updatedAt: string; stale: boolean; connectionName: string };
const rank = { available: 0, limited: 1, unknown: 2, 'sold-out': 3 };
const comparable = (quote: ListedQuote) => !quote.stale && rank[quote.availability] <= rank.limited;
const slug = (value: string) => (value.toLowerCase().replace(/[^a-z0-9]/g, ''));

function model(quote: ListedQuote) {
  const normalized = gpuName(quote.gpu, quote.vramGb) ??
    /\brtx[ _-]*(\d{4})\b/i.exec(quote.gpu)?.[0] ??
    quote.gpu.replace(/^(nvidia|amd)\s+/i, '').trim();
  return { id: slug(normalized) + '-' + quote.vramGb, name: normalized.toUpperCase() };
}

export function compareQuotes(quotes: ListedQuote[], filters: {
  provider?: string; gpu?: string; minVram?: number; available?: boolean; sort: 'price' | 'vram' | 'availability';
}) {
  const models = new Map(quotes.map(quote => {
    const { id, name } = model(quote);
    return [id, { id, name, vramGb: quote.vramGb }] as const;
  }));
  const bins = new Map<string, ListedQuote[]>();
  for (const quote of quotes) {
    const { id } = model(quote);
    if ((filters.provider && quote.provider !== filters.provider) || (filters.gpu && id !== filters.gpu) ||
        quote.vramGb < (filters.minVram ?? 0) ||
        (filters.available && (quote.stale || quote.availability !== 'available'))) continue;
    const group = bins.get(id) ?? [];
    group.push(quote);
    bins.set(id, group);
  }
  const groups = [...bins].map(([id, rows]) => {
    const optionRank = (quote: ListedQuote) => quote.stale ? rank.unknown : rank[quote.availability];
    rows.sort((a, b) => (filters.sort === 'availability' ? optionRank(a) - optionRank(b) : 0) ||
      a.hourlyUsd - b.hourlyUsd || a.id.localeCompare(b.id));
    const ready = rows.filter(comparable);
    const options = rows.map(option => {
      const sameSize = ready.filter(peer => peer.cards === option.cards);
      const best = comparable(option) && sameSize.every(peer => peer.hourlyUsd >= option.hourlyUsd);
      const peer = Math.min(...sameSize.filter(peer => peer.provider !== option.provider).map(peer => peer.hourlyUsd));
      const savingsPercent = best && peer < Infinity && peer > option.hourlyUsd
        ? Math.round((1 - option.hourlyUsd / peer) * 1000) / 10 : null;
      return { ...option, pricePerSecond: option.hourlyUsd / 3600, best, savingsPercent };
    });
    return { ...models.get(id)!, options,
      bestHourly: Math.min(...(ready.length ? ready : rows).map(option => option.hourlyUsd)),
      bestRank: Math.min(...rows.map(optionRank)),
    };
  });
  groups.sort((a, b) => (filters.sort === 'vram' ? b.vramGb - a.vramGb : 0) ||
    (filters.sort === 'availability' ? a.bestRank - b.bestRank : 0) || a.bestHourly - b.bestHourly ||
    a.name.localeCompare(b.name));
  return { groups, models: [...models.values()].sort((a, b) => a.name.localeCompare(b.name) || a.vramGb - b.vramGb) };
}
