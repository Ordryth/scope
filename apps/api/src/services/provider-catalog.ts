import { and, eq } from 'drizzle-orm';
import { gpuOffers, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';
import { fresh } from '../market/catalog.js';
import { gcpMachines } from '../market/gcp-machines.js';
import { gpuMemory } from '../market/config.js';
import { lambdaApi, lambdaPrices, type Offer } from '../market/feeds.js';
import { HttpError, request } from '../market/providers/contract.js';

export const directProvider = z.enum(['lambda', 'gcp', 'azure', 'coreweave', 'vast']);
function configuredKey() {
  const key = process.env.SCOPE_PROVIDER_ENCRYPTION_KEY ?? process.env.SCOPE_RUNPOD_ENCRYPTION_KEY;
  return key && /^[a-f0-9]{64}$/i.test(key) ? key : null;
}
export const providerPricingEnabled = () => configuredKey() !== null;
export function providerEncryptionKey() {
  const key = configuredKey();
  if (!key)
    throw new ApiError('SERVICE_UNAVAILABLE', 'Provider connections require a configured encryption key.');
  return Buffer.from(key, 'hex');
}
export const providerCredentialContext = (orgId: string, provider: string) => 'provider-catalog:' + orgId + ':' + provider;

const apiKey = z.string().trim().min(1).max(8192).regex(/^[\x21-\x7e]+$/);
const project = z.string().trim().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
const coreweaveOrigin = z.url().transform(value => new URL(value)).refine(url =>
  url.protocol === 'https:' && !url.port && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash &&
  (url.hostname === 'k8s.coreweave.com' || /^[a-z0-9-]+\.k8s\.[a-z0-9-]+\.coreweave\.com$/.test(url.hostname)),
  'Use the HTTPS Kubernetes API endpoint from your CoreWeave kubeconfig.').transform(url => url.origin);

const label = { name: z.string().trim().min(1).max(100).optional() };
export const providerInput = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('lambda'), apiKey, ...label }),
  z.strictObject({ provider: z.literal('gcp'), projectId: project.optional(),
    region: z.string().trim().regex(/^[a-z]+-[a-z]+[0-9]+$/).default('us-central1'), ...label,
    serviceAccount: z.object({
      type: z.literal('service_account'), project_id: project, client_email: z.email().max(255),
      private_key: z.string().trim().max(16384).regex(/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----$/),
    }),
  }),
  z.strictObject({ provider: z.literal('azure'), tenantId: z.uuid(), clientId: z.uuid(), subscriptionId: z.uuid(),
    clientSecret: z.string().min(1).max(4096), location: z.string().trim().regex(/^[a-z0-9]{2,32}$/).default('eastus'),
    resourceGroup: z.string().trim().regex(/^[\w.()-]{1,90}$/).optional(), ...label,
  }),
  z.strictObject({ provider: z.literal('coreweave'), apiKey,
    namespace: z.string().trim().max(63).regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/),
    endpoint: coreweaveOrigin.default('https://k8s.coreweave.com'), ...label,
  }),
  z.strictObject({ provider: z.literal('vast'), apiKey, ...label }),
]);
export type ProviderInput = z.infer<typeof providerInput>;
type Input<T extends ProviderInput['provider']> = Extract<ProviderInput, { provider: T }>;
type Catalog = {
  account: string;
  region: string | null;
  quotes: {
    region: string; gpu: string; instanceType: string; vramGb: number; cards: number; hourlyUsd: number;
    availability: 'available' | 'sold-out' | 'unknown'; note: string; launch: null;
  }[];
};

function offer(row: Offer, note: string, availability: Catalog['quotes'][number]['availability'] = 'unknown') {
  if (!row.hourly || !row.vram || !row.cards) return [];
  return [{ region: row.region, gpu: row.gpu, instanceType: row.instanceType, vramGb: row.vram,
    cards: row.cards, hourlyUsd: row.hourly / 1e6, availability, note, launch: null }];
}

const referencePrices = {
  gcp: [
    ['n1-standard-4+nvidia-tesla-t4', 't4', 0.35],
    ['g2-standard-4', 'l4', 0.81],
    ['a2-highgpu-1g', 'a100-40gb', 2.93],
    ['a2-ultragpu-1g', 'a100-80gb', 3.67],
  ],
  azure: [
    ['Standard_NC4as_T4_v3', 't4', 0.52],
    ['Standard_NV36ads_A10_v5', 'a10', 1.80],
    ['Standard_NC24ads_A100_v4', 'a100-80gb', 3.67],
  ],
  coreweave: [
    ['RTX A4000', 'RTX A4000', 0.24, 16],
    ['RTX A5000', 'RTX A5000', 0.34, 24],
    ['A100 40GB', 'a100-40gb', 1.21, 40],
    ['A100 80GB', 'a100-80gb', 1.89, 80],
    ['H100 80GB', 'h100', 4.25, 80],
  ],
} as const;

async function publishedPrices(db: Database, provider: keyof typeof referencePrices, region?: string) {
  const rows = await db.select().from(gpuOffers).where(and(eq(gpuOffers.provider, provider),
    region ? eq(gpuOffers.region, region) : undefined));
  const prices = new Map(rows.filter(row => fresh(row) && row.hourly && row.vram && row.cards)
    .map(row => [row.instanceType, { ...row, reference: false }]));
  for (const [instanceType, gpu, hourlyUsd, memory] of referencePrices[provider]) {
    if (!prices.has(instanceType)) prices.set(instanceType, { id: instanceType, provider, region: region ?? 'global',
      instanceType, gpu, vram: memory ?? gpuMemory[gpu]!, cards: 1, hourly: hourlyUsd * 1e6, spotHourly: null,
      availability: 'unknown', source: 'Reference estimate', updatedAt: new Date(), reference: true });
  }
  return [...prices.values()];
}

async function oauth(url: string, form: Record<string, string>) {
  const response = await fetch(url, { method: 'POST', body: new URLSearchParams(form),
    redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new HttpError(response.status);
  return z.object({ access_token: z.string().min(1) }).parse(await response.json()).access_token;
}

async function googleToken(account: Input<'gcp'>['serviceAccount']) {
  const endpoint = 'https://oauth2.googleapis.com/token';
  let assertion: string;
  try {
    assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/compute.readonly' })
      .setProtectedHeader({ alg: 'RS256' }).setIssuer(account.client_email).setAudience(endpoint)
      .setIssuedAt().setExpirationTime('5m').sign(await importPKCS8(account.private_key, 'RS256'));
  } catch {
    throw new ApiError('BAD_REQUEST', 'The Google Cloud service account private key is invalid.');
  }
  return 'Bearer ' + await oauth(endpoint, {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
  });
}

async function googleCatalog(db: Database, input: Input<'gcp'>): Promise<Catalog> {
  const projectId = input.projectId ?? input.serviceAccount.project_id;
  const token = await googleToken(input.serviceAccount);
  const root = 'https://compute.googleapis.com/compute/v1/projects/' + projectId;
  const region = input.region;
  const info = await request<{ zones?: string[]; quotas?: { metric: string; usage: number; limit: number }[] }>(
    root + '/regions/' + region, token);
  const zones = (info.zones ?? []).map(path => path.split('/').at(-1) ?? '')
    .filter(zone => zone.startsWith(region + '-') && /^[a-z0-9-]+$/.test(zone));
  const prices = await publishedPrices(db, 'gcp', region);
  const oneZone = async (zone: string, path: string) => {
    try {
      await request(root + '/zones/' + zone + '/' + path, token);
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return false;
      throw error;
    }
  };
  const quotaByGpu: Record<string, string> = {
    t4: 'NVIDIA_T4_GPUS', l4: 'NVIDIA_L4_GPUS', 'a100-40gb': 'NVIDIA_A100_GPUS',
    'a100-80gb': 'NVIDIA_A100_80GB_GPUS', h100: 'NVIDIA_H100_GPUS',
  };
  const quotes = await Promise.all(prices.filter(row => gcpMachines.some(machine => machine.instance === row.instanceType))
    .map(async row => {
      const [machine, accelerator] = row.instanceType.split('+');
      const visible = await Promise.all(zones.map(async zone => await oneZone(zone, 'machineTypes/' + machine) &&
        (!accelerator || await oneZone(zone, 'acceleratorTypes/' + accelerator))));
      if (!visible.some(Boolean)) return [];
      const quota = info.quotas?.find(quota => quota.metric === quotaByGpu[row.gpu]);
      const short = quota && quota.limit - quota.usage < row.cards;
      const price = row.reference ? 'Reference price estimate.' : 'Public Compute Engine price.';
      return offer(row, price + (short ? ' Regional GPU quota is insufficient.' : ' Capacity is unconfirmed.'),
        short ? 'sold-out' : 'unknown');
    }));
  return { account: projectId, region, quotes: quotes.flat() };
}

type AzureSku = { name: string; resourceType: string; locations: string[]; restrictions?: { type: string }[] };
type AzureSkuPage = { value: AzureSku[]; nextLink?: string };
async function azureCatalog(db: Database, input: Input<'azure'>): Promise<Catalog> {
  const token = 'Bearer ' + await oauth('https://login.microsoftonline.com/' + input.tenantId + '/oauth2/v2.0/token', {
    client_id: input.clientId, client_secret: input.clientSecret, grant_type: 'client_credentials',
    scope: 'https://management.azure.com/.default',
  });
  const origin = 'https://management.azure.com';
  const subscription = '/subscriptions/' + input.subscriptionId;
  if (input.resourceGroup) await request(origin + subscription + '/resourcegroups/' +
    encodeURIComponent(input.resourceGroup) + '?api-version=2021-04-01', token);
  const pathname = subscription + '/providers/Microsoft.Compute/skus';
  const params = new URLSearchParams({ 'api-version': '2021-07-01', '$filter': "location eq '" + input.location + "'" });
  let next: string | undefined = origin + pathname + '?' + params;
  const skus = new Map<string, AzureSku>();
  for (let page = 0; next && page < 25; page++) {
    const url: URL = new URL(next);
    if (url.origin !== origin || url.username || url.password || url.pathname.toLowerCase() !== pathname.toLowerCase())
      throw new Error('Unexpected Azure SKU page');
    const data: AzureSkuPage = await request(url.href, token);
    for (const sku of data.value) {
      if (sku.resourceType === 'virtualMachines' && sku.locations.some(location => location.toLowerCase() === input.location))
        skus.set(sku.name.toLowerCase(), sku);
    }
    next = data.nextLink;
  }
  if (next) throw new Error('Too many Azure SKU pages');
  const prices = await publishedPrices(db, 'azure', input.location);
  return { account: input.subscriptionId, region: input.location, quotes: prices.flatMap(row => {
    const sku = skus.get(row.instanceType.toLowerCase());
    if (!sku) return [];
    const unavailable = sku.restrictions?.some(restriction => restriction.type.toLowerCase() === 'location');
    const price = row.reference ? 'Reference price estimate.' : 'Public Azure Retail price.';
    return offer(row, price + (unavailable ? ' Restricted for this subscription.' : ' Capacity is unconfirmed.'),
      unavailable ? 'sold-out' : 'unknown');
  }) };
}

const vastApi = 'https://console.vast.ai/api/v0';
const vastOffers = z.object({ offers: z.array(z.object({
  id: z.number().int().positive(), gpu_name: z.string().trim().min(1).max(120),
  gpu_ram: z.number().positive(), num_gpus: z.number().int().positive(),
  dph_total: z.number().positive(), geolocation: z.string().trim().max(120).optional().nullable(),
}).catch(() => ({ id: 0, gpu_name: '', gpu_ram: 0, num_gpus: 0, dph_total: 0, geolocation: null }))) });

export async function providerCatalog(db: Database, input: ProviderInput, verify = false): Promise<Catalog> {
  switch (input.provider) {
    case 'lambda': {
      if (verify) await request(lambdaApi + '/instances', 'Bearer ' + input.apiKey);
      const rows = await lambdaPrices([], input.apiKey);
      return { account: 'Lambda Cloud', region: null, quotes: rows.flatMap(row => {
        const available = row.availability === 'available';
        return offer(row, 'Live Lambda price and capacity.', available ? 'available' : 'sold-out');
      }) };
    }
    case 'gcp':
      return googleCatalog(db, input);
    case 'azure':
      return azureCatalog(db, input);
    case 'coreweave': {
      await request(input.endpoint + '/api/v1/namespaces/' + input.namespace + '/pods?limit=1', 'Bearer ' + input.apiKey);
      const rows = await publishedPrices(db, 'coreweave');
      return { account: input.namespace, region: null, quotes: rows.flatMap(row => offer(row,
        (row.reference ? 'Reference price estimate.' : 'Public CoreWeave node price.') + ' Cluster capacity is unconfirmed.')) };
    }
    case 'vast': {
      const token = 'Bearer ' + input.apiKey;
      const account = await request<{ username?: string; id?: number }>(vastApi + '/users/current', token);
      const data = await request<unknown>(vastApi + '/bundles', token, 'POST', {
        rentable: { eq: true }, rented: { eq: false }, verified: { eq: true },
        type: 'ondemand', order: [['dph_total', 'asc']], limit: 120,
      });
      return { account: typeof account.username === 'string' && account.username.trim() ? account.username.trim().slice(0, 120) :
        account.id ? 'Vast.ai user ' + account.id : 'Vast.ai', region: null,
        quotes: vastOffers.parse(data).offers.filter(row => row.id > 0).map(row => ({
          region: row.geolocation || 'Unspecified', gpu: row.gpu_name.replaceAll('_', ' '),
          instanceType: 'Offer ' + row.id, vramGb: Math.round(row.gpu_ram / 1024), cards: row.num_gpus,
          hourlyUsd: row.dph_total, availability: 'available' as const, note: 'Live Vast.ai on-demand offer.', launch: null,
        })).filter(row => row.vramGb > 0) };
    }
  }
}
