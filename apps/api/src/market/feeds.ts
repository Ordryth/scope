import { PricingClient, paginateGetProducts } from '@aws-sdk/client-pricing';
import {
  EC2Client,
  paginateDescribeSpotPriceHistory,
  paginateDescribeInstanceTypeOfferings,
  paginateDescribeInstanceTypes,
  type _InstanceType,
} from '@aws-sdk/client-ec2';
import { GoogleAuth } from 'google-auth-library';
import { load } from 'cheerio';
import type { gpuOffers } from '@scope/db';
import { publishedHardware } from './hardware-data.js';
import { gpuMemory, type RemotePool } from './config.js';

export type Offer = typeof gpuOffers.$inferSelect;
const micros = (usd: number) => (Number.isFinite(usd) && usd > 0 ? Math.round(usd * 1e6) : null);
function row(
  provider: string,
  region: string,
  instanceType: string,
  gpu: string,
  cards: number,
  hourly: number | null,
  spotHourly: number | null,
  source: string,
  availability = 'unknown',
  vram = gpuMemory[gpu]!,
) {
  return {
    id: [provider, region, instanceType].join('/'),
    provider,
    region,
    instanceType,
    gpu,
    vram,
    cards,
    hourly,
    spotHourly,
    source,
    availability,
    updatedAt: new Date(),
  };
}
export async function json<T>(url: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(new URL(url).hostname + ' returned HTTP ' + res.status);
  return res.json() as Promise<T>;
}

const catalogMemory = new Map(publishedHardware.flatMap(group => group.models
  .filter(model => model.vram !== null)
  .map(model => [group.provider + '/' + model.type, model.vram!] as const)));

export async function awsPrices(region: string) {
  const ec2 = new EC2Client({ region, maxAttempts: 2 });
  const pricing = new PricingClient({ region: 'us-east-1', maxAttempts: 2 });
  try {
    const families = ['g*', 'p*'];
    const shapes = new Map<string, { gpu: string; cards: number; vram: number }>();
    for await (const page of paginateDescribeInstanceTypes(
      { client: ec2 },
      { Filters: [{ Name: 'instance-type', Values: families }] },
    ))
      for (const spec of page.InstanceTypes ?? []) {
        const chip = spec.GpuInfo?.Gpus?.[0];
        const vram = Math.round((chip?.MemoryInfo?.SizeInMiB ?? 0) / 1024);
        const gpu = gpuName(chip?.Name ?? '', vram) ?? chip?.Name?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
        if (spec.InstanceType && chip?.Count && gpu && vram)
          shapes.set(spec.InstanceType, { gpu, cards: chip.Count, vram: gpuMemory[gpu] ?? vram });
      }
    const instances = [...shapes.keys()] as _InstanceType[];
    if (!instances.length) return [];
    const listed = new Set<string>();
    for await (const page of paginateDescribeInstanceTypeOfferings(
      { client: ec2 },
      { LocationType: 'region', Filters: [{ Name: 'instance-type', Values: instances }] },
    ))
      for (const offer of page.InstanceTypeOfferings ?? [])
        if (offer.InstanceType) listed.add(offer.InstanceType);
    const spots = new Map<string, number>();
    // Use the highest current zonal quote as the regional ceiling.
    const zones = new Map<string, { time: number; price: number; type: string }>();
    for (let offset = 0; offset < instances.length; offset += 100) {
      for await (const page of paginateDescribeSpotPriceHistory(
        { client: ec2 },
        { InstanceTypes: instances.slice(offset, offset + 100), ProductDescriptions: ['Linux/UNIX'], StartTime: new Date() },
      ))
        for (const item of page.SpotPriceHistory ?? []) {
          const key = item.InstanceType + '/' + item.AvailabilityZone;
          const time = item.Timestamp?.getTime() ?? 0;
          if (item.InstanceType && time > (zones.get(key)?.time ?? -1))
            zones.set(key, { type: item.InstanceType, price: Number(item.SpotPrice), time });
        }
    }
    for (const z of zones.values()) spots.set(z.type, Math.max(z.price, spots.get(z.type) ?? 0));
    const rows = [];
    const offered = instances.filter((i) => listed.has(i));
    for (let offset = 0; offset < offered.length; offset += 16) {
      const filters = {
        regionCode: region,
        operatingSystem: 'Linux',
        tenancy: 'Shared',
        preInstalledSw: 'NA',
        capacitystatus: 'Used',
        operation: 'RunInstances',
      };
      for await (const page of paginateGetProducts(
        { client: pricing },
        {
          ServiceCode: 'AmazonEC2',
          Filters: [
            ...Object.entries(filters).map(([Field, Value]) => ({
              Type: 'TERM_MATCH' as const,
              Field,
              Value,
            })),
            { Type: 'ANY_OF', Field: 'instanceType', Value: offered.slice(offset, offset + 16).join(',') },
          ],
        },
      ))
        for (const raw of page.PriceList ?? []) {
          const product = JSON.parse(raw) as {
            product: { attributes: { instanceType: string } };
            terms: {
              OnDemand: Record<
                string,
                { priceDimensions: Record<string, { unit: string; pricePerUnit: { USD: string } }> }
              >;
            };
          };
          const dims = Object.values(product.terms.OnDemand).flatMap((t) => Object.values(t.priceDimensions));
          const usd = Number(dims.find((d) => d.unit === 'Hrs')?.pricePerUnit.USD);
          const instance = product.product.attributes.instanceType,
            shape = shapes.get(instance);
          if (shape && micros(usd))
            rows.push(
              row(
                'aws',
                region,
                instance,
                shape.gpu,
                shape.cards,
                micros(usd),
                micros(spots.get(instance) ?? 0),
                'AWS Pricing / EC2',
                'unknown',
                shape.vram,
              ),
            );
        }
    }
    return rows;
  } finally {
    pricing.destroy();
    ec2.destroy();
  }
}
const azureShapes: Record<string, [string, number]> = {
  Standard_ND96isr_MI300X_v5: ['amd-instinct-mi300x', 8],
  Standard_ND128isr_NDR_GB200_v6: ['gb200', 4],
  Standard_ND128isr_GB300_v6: ['gb300', 4],
  Standard_ND128isrG5_GB300_v6: ['gb300', 4],
  Standard_NC40ads_H100_v5: ['h100-nvl', 1],
  Standard_NC80adis_H100_v5: ['h100-nvl', 2],
  Standard_NC6s_v3: ['v100-16gb', 1],
  Standard_NC12s_v3: ['v100-16gb', 2],
  Standard_NC24s_v3: ['v100-16gb', 4],
  Standard_NC24rs_v3: ['v100-16gb', 4],
  Standard_NC4as_T4_v3: ['t4', 1],
  Standard_NC8as_T4_v3: ['t4', 1],
  Standard_NC16as_T4_v3: ['t4', 1],
  Standard_NC64as_T4_v3: ['t4', 4],
  Standard_NV36ads_A10_v5: ['a10', 1],
  Standard_NV72ads_A10_v5: ['a10', 2],
  Standard_NC24ads_A100_v4: ['a100-80gb', 1],
  Standard_NC48ads_A100_v4: ['a100-80gb', 2],
  Standard_NC96ads_A100_v4: ['a100-80gb', 4],
  Standard_ND96amsr_A100_v4: ['a100-80gb', 8],
  Standard_ND96asr_v4: ['a100-40gb', 8],
  Standard_ND96isr_H100_v5: ['h100', 8],
  Standard_ND96isr_H200_v5: ['h200', 8],
};
export async function azurePrices(region: string) {
  if (!/^[a-z0-9]+$/.test(region)) throw new Error('Invalid Azure region');
  let url =
    'https://prices.azure.com/api/retail/prices?' +
    new URLSearchParams({
      $filter:
        "serviceName eq 'Virtual Machines' and priceType eq 'Consumption' and armRegionName eq '" +
        region +
        "' and startswith(armSkuName, 'Standard_N')",
    });
  const rows = new Map<string, Offer>();
  while (url) {
    if (new URL(url).origin !== 'https://prices.azure.com')
      throw new Error('Unexpected Azure pagination origin');
    const page = await json<{
      NextPageLink: string;
      Items: {
        armSkuName: string;
        skuName: string;
        unitPrice: number;
        productName: string;
        unitOfMeasure: string;
        currencyCode: string;
        effectiveStartDate: string;
      }[];
    }>(url);
    for (const i of page.Items) {
      const shape = azureShapes[i.armSkuName];
      if (
        !shape ||
        /windows|low priority/i.test(i.productName + ' ' + i.skuName) ||
        i.unitOfMeasure !== '1 Hour' ||
        i.currencyCode !== 'USD' ||
        Date.parse(i.effectiveStartDate) > Date.now() ||
        !micros(i.unitPrice)
      )
        continue;
      const r =
        rows.get(i.armSkuName) ??
        row('azure', region, i.armSkuName, ...shape, null, null, 'Azure Retail Prices', 'unknown', catalogMemory.get('azure/' + shape[0]) ?? gpuMemory[shape[0]]);
      r[/spot/i.test(i.skuName) ? 'spotHourly' : 'hourly'] = micros(i.unitPrice);
      rows.set(i.armSkuName, r);
    }
    url = page.NextPageLink;
  }
  return [...rows.values()];
}
export function gpuName(s: string, vram?: number) {
  const n = s.toLowerCase();
  if (n.includes('a100')) return (vram ?? 0) > 60 || /80\s?gb/.test(n) ? 'a100-80gb' : 'a100-40gb';
  if (/\bv100\b/.test(n.replaceAll('_', ' '))) return (vram ?? 0) > 20 || /32\s?gb/.test(n) ? 'v100-32gb' : 'v100-16gb';
  const rtx = /rtx[ -]+pro[ -]+(?:server[ -]+)?(4500|6000)/i.exec(n);
  if (rtx) return 'rtx-pro-' + rtx[1];
  if (/h100[ _-]*nvl/.test(n)) return 'h100-nvl';
  if (/quadro.*rtx[ _-]*6000|\brtx[ _-]*6000\b/.test(n)) return 'quadro-rtx-6000';
  if (/v520/i.test(n)) return 'amd-radeon-pro-v520';
  return ['gh200', 'a6000', 'm60', 'gb300', 'gb200', 'b300', 'b200', 'h200', 'h100', 'a10g', 'a10', 'l40s', 'l40', 'l4', 't4', 'p4'].find((g) =>
    new RegExp('\\b' + g + '\\b').test(n.replaceAll('_', ' ')),
  );
}
export async function coreweavePrices(regions: Map<string, string[]>) {
  const res = await fetch('https://www.coreweave.com/pricing', { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('CoreWeave pricing HTTP ' + res.status);
  const $ = load(await res.text()),
    rows: Offer[] = [];
  for (const el of $('.table-grid').toArray()) {
    const cells = $(el).children('.table-v2-cell');
    const instance = cells.first().find('[data-product]').attr('data-product');
    const vram = Number(cells.eq(2).text().trim()),
      cards = Number.parseInt(cells.eq(1).text(), 10);
    const gpu = gpuName(cells.first().text(), vram);
    const price = (sel: string) =>
      micros(
        Number(
          $(el)
            .find(sel + ' .item-value')
            .first()
            .text()
            .replace(/[$,]/g, ''),
        ),
      );
    if (!instance || !gpu || !vram || !cards || !price('.instance-price')) continue;
    for (const region of regions.get(instance) ?? ['global'])
      rows.push(
        row(
          'coreweave',
          region,
          instance,
          gpu,
          cards,
          price('.instance-price'),
          price('.spot-price'),
          'CoreWeave published node pricing',
          'unknown',
          vram,
        ),
      );
  }
  if (!rows.length) throw new Error('CoreWeave pricing page contained no recognized node tariffs');
  return rows;
}
export const lambdaApi = 'https://cloud.lambda.ai/api/v1';
export function lambdaHeaders() {
  if (!process.env.LAMBDA_API_KEY) throw new Error('Missing LAMBDA_API_KEY');
  return { authorization: 'Bearer ' + process.env.LAMBDA_API_KEY, 'content-type': 'application/json' };
}
export async function lambdaPrices(pools: RemotePool[]) {
  const { data } = await json<{
    data: Record<
      string,
      {
        instance_type: {
          name: string;
          description: string;
          price_cents_per_hour: number;
          specs: { gpus: number };
        };
        regions_with_capacity_available: { name: string }[];
      }
    >;
  }>(lambdaApi + '/instance-types', { headers: lambdaHeaders() });
  const rows: Offer[] = [];
  for (const { instance_type: t, regions_with_capacity_available: regions } of Object.values(data)) {
    const gpu = gpuName(t.description + ' ' + t.name);
    if (!gpu || !t.specs.gpus || !t.price_cents_per_hour) continue;
    const stocked = new Set(regions.map((r) => r.name));
    const known = new Set([
      ...stocked,
      ...pools.filter((p) => p.provider === 'lambda' && p.instanceType === t.name).map((p) => p.region),
    ]);
    for (const region of known.size ? known : ['unspecified'])
      rows.push(
        row(
          'lambda',
          region,
          t.name,
          gpu,
          t.specs.gpus,
          t.price_cents_per_hour * 10000,
          null,
          'Lambda instance-types',
          stocked.has(region) ? 'available' : 'unavailable',
          catalogMemory.get('lambda/' + gpu) ?? gpuMemory[gpu],
        ),
      );
  }
  return rows;
}
// Lambda publishes per-GPU rates. Store the full node rate to match regional feeds.
export function lambdaPublicOffers(html: string): Offer[] {
  const $ = load(html);
  const rows: Offer[] = [];
  for (const el of $('tr[data-plan]').toArray()) {
    const cells = $(el);
    const vram = Number.parseInt(cells.find('[data-label="VRAM/GPU"]').text(), 10);
    if (!vram) continue;
    const label = cells.closest('[role="tabpanel"]').attr('aria-labelledby');
    const tab = label && $.root().find('[role="tab"]').toArray().find(t => $(t).attr('id') === label);
    const count = tab && /^(\d+)x$/i.exec($(tab).text().trim());
    const model = cells.attr('data-plan')!;
    const gpu = gpuName(model, vram);
    const rate = cells.find('[data-label^="PRICE/GPU/HR"]').text().trim();
    if (!gpu || !count || !/^\$[\d,.]+$/.test(rate)) continue;
    const cards = Number(count[1]);
    const hourly = micros(Number(rate.slice(1).replaceAll(',', '')) * cards);
    if (hourly) rows.push(row('lambda', 'unspecified', cards + 'x ' + model + ' ' + vram + 'GB',
      gpu, cards, hourly, null, 'Lambda published instance pricing', 'unknown', vram));
  }
  if (!rows.length) throw new Error('No Lambda public GPU prices found');
  return rows;
}
export async function lambdaPublicPrices() {
  const res = await fetch('https://lambda.com/pricing', { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error('Lambda pricing HTTP ' + res.status);
  return lambdaPublicOffers(await res.text());
}
interface BillingSku {
  skuId: string;
  description: string;
  category: { usageType: string };
  serviceRegions: string[];
  pricingInfo: {
    effectiveTime: string;
    pricingExpression: {
      usageUnit: string;
      tieredRates: { unitPrice: { units?: string; nanos?: number } }[];
    };
  }[];
}
const gcpShapes = [
  {
    instance: 'n1-standard-4+nvidia-tesla-t4',
    gpu: 't4',
    cards: 1,
    cpu: 4,
    ram: 15,
    family: 'N1',
    chip: /\bT4\b/i,
  },
  { instance: 'n1-standard-4+nvidia-tesla-p4', gpu: 'p4', cards: 1, cpu: 4, ram: 15, family: 'N1', chip: /\bP4\b/i },
  { instance: 'n1-standard-4+nvidia-tesla-v100', gpu: 'v100-16gb', cards: 1, cpu: 4, ram: 15, family: 'N1', chip: /\bV100\b/i },
  { instance: 'a4-highgpu-8g', gpu: 'b200', cards: 8, cpu: 224, ram: 3968, family: 'A4', chip: /\bB200\b/i },
  { instance: 'a4x-highgpu-4g', gpu: 'gb200', cards: 4, cpu: 140, ram: 884, family: 'A4X', chip: /\bGB200\b/i },
  { instance: 'g2-standard-4', gpu: 'l4', cards: 1, cpu: 4, ram: 16, family: 'G2', chip: /\bL4\b/i },
  {
    instance: 'a2-highgpu-1g',
    gpu: 'a100-40gb',
    cards: 1,
    cpu: 12,
    ram: 85,
    family: 'A2',
    chip: /\bA100\b(?!.*80\s?GB)/i,
  },
  {
    instance: 'a2-ultragpu-1g',
    gpu: 'a100-80gb',
    cards: 1,
    cpu: 12,
    ram: 170,
    family: 'A2',
    chip: /A100.*80\s?GB/i,
  },
  {
    instance: 'a3-highgpu-8g',
    gpu: 'h100',
    cards: 8,
    cpu: 208,
    ram: 1872,
    family: 'A3',
    chip: /\bH100\b/i,
  },
  {
    instance: 'a3-ultragpu-8g',
    gpu: 'h200',
    cards: 8,
    cpu: 224,
    ram: 2952,
    family: 'A3 Ultra',
    chip: /\bH200\b/i,
  },
];
// Price only unambiguous hourly SKUs. A GPU-only tariff omits CPU and RAM.
export function discoverGcp(skus: BillingSku[], regions: string[]) {
  const rows: Offer[] = [];
  for (const region of regions)
    for (const shape of gcpShapes) {
      const total = (spot: boolean) => {
        const regional = skus.filter(
          (s) =>
            s.serviceRegions.includes(region) &&
            (spot
              ? ['Preemptible', 'Spot'].includes(s.category.usageType)
              : s.category.usageType === 'OnDemand'),
        );
        const family = shape.family === 'N1' ? '(N1|Predefined)' : shape.family;
        const cpu = new RegExp(family + ' (?:Predefined )?Instance Core', 'i');
        const ram = new RegExp(family + ' (?:Predefined )?Instance Ram', 'i');
        function unit(filter: (s: string) => boolean, unit: string) {
          const rates = regional
            .filter(
              (s) =>
                filter(s.description) &&
                !/commit|premium|sole.tenan|custom|virtual workstation|reservation fee/i.test(s.description),
            )
            .flatMap((s) => {
              const e = s.pricingInfo.at(-1)?.pricingExpression;
              if (e?.usageUnit !== unit || e.tieredRates.length !== 1) return [];
              const r = e.tieredRates[0]!.unitPrice;
              return [Number(r.units ?? 0) + (r.nanos ?? 0) / 1e9];
            });
          return rates.length && new Set(rates).size === 1 ? rates[0]! : NaN;
        }
        return micros(
          shape.cpu * unit((s) => cpu.test(s), 'h') +
            shape.ram * unit((s) => ram.test(s), 'GiBy.h') +
            shape.cards * unit((s) => shape.chip.test(s) && /GPU/i.test(s), 'h'),
        );
      };
      const hourly = total(false),
        spot = total(true);
      if (hourly || spot)
        rows.push(
          row('gcp', region, shape.instance, shape.gpu, shape.cards, hourly, spot, 'Google Cloud Billing'),
        );
    }
  return rows;
}
export async function gcpPrices(pools: Extract<RemotePool, { provider: 'gcp' }>[], regions: string[]) {
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'] });
  const key = process.env.SCOPE_GCP_BILLING_KEY;
  const skus = new Map<string, BillingSku>();
  let token = '';
  do {
    const query = new URLSearchParams({ currencyCode: 'USD', pageSize: '5000', pageToken: token });
    const url = 'https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus?' + query;
    type Page = { skus?: BillingSku[]; nextPageToken?: string };
    const data = key
      ? await json<Page>(url, { headers: { 'x-goog-api-key': key } })
      : (await auth.request<Page>({ url, timeout: 30000 })).data;
    for (const sku of data.skus ?? []) skus.set(sku.skuId, sku);
    token = data.nextPageToken ?? '';
  } while (token);
  return [
    ...discoverGcp([...skus.values()], [...new Set([...regions, ...pools.map((p) => p.region)])]),
    ...pools
      .filter((p) => p.skuComponents.length)
      .map((p) => {
        const cost = (parts: { sku: string; quantity: number }[]) => {
          let total = 0;
          for (const part of parts) {
            const sku = skus.get(part.sku);
            const e = sku?.pricingInfo.at(-1)?.pricingExpression;
            if (
              !sku?.serviceRegions.includes(p.region) ||
              !e ||
              !['h', 'GiBy.h'].includes(e.usageUnit) ||
              e.tieredRates.length !== 1
            )
              return null;
            const rate = e.tieredRates[0]!.unitPrice;
            total += part.quantity * (Number(rate.units ?? 0) + (rate.nanos ?? 0) / 1e9);
          }
          return micros(total);
        };
        return row(
          'gcp',
          p.region,
          p.instanceType,
          p.gpu,
          p.cards,
          cost(p.skuComponents),
          cost(p.spotComponents),
          'Google Cloud Billing',
        );
      }),
  ];
}
