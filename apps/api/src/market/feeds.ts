import { PricingClient, paginateGetProducts } from '@aws-sdk/client-pricing';
import {
  EC2Client,
  paginateDescribeInstanceTypeOfferings,
  paginateDescribeInstanceTypes,
  type _InstanceType,
} from '@aws-sdk/client-ec2';
import { GoogleAuth } from 'google-auth-library';
import { parse } from 'node-html-parser';
import type { gpuOffers } from '@scope/db';
import { regionalSpotPrices } from '../services/aws-spot.js';
import { gcpMachines, gcpMachineRegions } from './gcp-machines.js';
import { publishedHardware } from './hardware-data.js';
import { gpuMemory, type RemotePool } from './config.js';
import { HttpError } from './providers/contract.js';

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
  if (!res.ok) throw new HttpError(res.status);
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
    const spots = await regionalSpotPrices(ec2, instances);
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
  const document = parse(await res.text());
  const rows: Offer[] = [];
  for (const el of document.querySelectorAll('.table-grid')) {
    const [model, count, memory] = el.children.filter(cell => cell.classList.contains('table-v2-cell'));
    if (!model || !count || !memory) continue;
    const instance = model.querySelector('[data-product]')?.getAttribute('data-product');
    const vram = Number(memory.textContent.trim());
    const cards = Number.parseInt(count.textContent, 10);
    const gpu = gpuName(model.textContent, vram);
    const price = (selector: string) => micros(Number(el.querySelector(selector)?.textContent.replace(/[$,]/g, '')));
    const onDemand = price('.instance-price .item-value');
    if (!instance || !gpu || !vram || !cards || !onDemand) continue;
    const spot = price('.spot-price .item-value');
    for (const region of regions.get(instance) ?? ['global'])
      rows.push(
        row(
          'coreweave',
          region,
          instance,
          gpu,
          cards,
          onDemand,
          spot,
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
export async function lambdaPrices(pools: RemotePool[], apiKey?: string) {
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
  }>(lambdaApi + '/instance-types', { headers: apiKey ? { authorization: 'Bearer ' + apiKey } : lambdaHeaders() });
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
  const document = parse(html);
  const tabs = new Map(document.querySelectorAll('[role="tab"]').map(tab => [tab.id, tab.textContent.trim()]));
  const rows: Offer[] = [];
  for (const el of document.querySelectorAll('tr[data-plan]')) {
    const vram = Number.parseInt(el.querySelector('[data-label="VRAM/GPU"]')?.textContent ?? '', 10);
    if (!vram) continue;
    const label = el.closest('[role="tabpanel"]')?.getAttribute('aria-labelledby');
    const count = label && /^(\d+)x$/i.exec(tabs.get(label) ?? '');
    const model = el.getAttribute('data-plan')!;
    const gpu = gpuName(model, vram);
    const rate = el.querySelector('[data-label^="PRICE/GPU/HR"]')?.textContent.trim() ?? '';
    if (!gpu || !count || !/^\$[\d,.]+$/.test(rate)) continue;
    const cards = Number(count[1]);
    const hourly = micros(Number(rate.slice(1).replaceAll(',', '')) * cards);
    if (hourly) rows.push(row('lambda', 'unspecified', cards + 'x ' + model + ' ' + vram + 'GB',
      gpu, cards, hourly, null, 'Lambda published instance pricing', 'unknown', vram));
  }
  if (!rows.length) throw new Error('No Lambda public GPU prices found');
  return rows;
}
export async function runpodPrices() {
  const { podCatalog } = await import('./providers/runpod.js');
  const rows: Offer[] = [];
  for (const g of await podCatalog()) {
    const type = gpuName(g.id, g.memory) ?? g.id;
    for (const dc of g.dataCenters ?? []) {
      const available = ['LOW','MEDIUM','HIGH'].includes(dc.availability);
      rows.push(row('runpod', dc.id, g.id, type, 1, g.price?.secure ?? null, null,
        'RunPod Secure Cloud catalog', available ? (dc.availability === 'LOW' ? 'limited' : 'available') :
          dc.availability === 'NONE' ? 'unavailable' : 'unknown', g.memory));
    }
  }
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
    pricingExpression: {
      usageUnit: string;
      tieredRates: { unitPrice: { units?: string; nanos?: number } }[];
    };
  }[];
}
const componentNames = new Set(gcpMachines.flatMap(m => m.components.map(([name]) => name)));

// Match the whole product. Reservations, DWS and other accelerator variants
// can carry the same usageType as an ordinary VM.
function billingProduct(description: string) {
  return description
    .replace(/ (?:running )?in .+$/i, '')
    .replace(/^Spot Preemptible /i, '')
    .replace(/ attached to (?:Spot Preemptible )?VMs$/i, '');
}

export function discoverGcp(skus: Iterable<BillingSku>, regions: string[]) {
  const rates = new Map<string, number>();
  for (const sku of skus) {
    const name = billingProduct(sku.description);
    if (!componentNames.has(name) || !['Spot', 'Preemptible', 'OnDemand'].includes(sku.category.usageType)) continue;
    // Some explicitly named Spot slices are classified as OnDemand by the Billing API.
    const spot = sku.category.usageType !== 'OnDemand' || /\bSpot Preemptible\b/i.test(sku.description);
    const expression = sku.pricingInfo.at(-1)?.pricingExpression;
    if (expression?.tieredRates.length !== 1) continue;
    const price = expression.tieredRates[0]!.unitPrice;
    const rate = Number(price.units ?? 0) + (price.nanos ?? 0) / 1e9;
    for (const region of sku.serviceRegions) {
      const key = [region, spot, name, expression.usageUnit].join('/');
      const previous = rates.get(key);
      rates.set(key, previous === undefined || previous === rate ? rate : NaN);
    }
  }

  const rows: Offer[] = [];
  const allowed = new Set(regions);
  for (const machine of gcpMachines) {
    for (const region of gcpMachineRegions[machine.series]) {
      if (!allowed.has(region)) continue;
      function total(spot: boolean) {
        let usd = 0;
        for (const [name, unit, quantity] of machine.components) {
          const rate = rates.get([region, spot, name, unit].join('/'));
          if (rate === undefined || !Number.isFinite(rate) || rate < 0) return null;
          usd += quantity * rate;
        }
        return micros(usd);
      }
      const hourly = machine.spotOnly ? null : total(false);
      const spotHourly = total(true);
      if (hourly || spotHourly)
        rows.push(row('gcp', region, machine.instance, machine.gpu, machine.cards, hourly, spotHourly, 'Google Cloud Billing'));
    }
  }
  return rows;
}
export async function gcpPrices(pools: Extract<RemotePool, { provider: 'gcp' }>[], regions: string[]) {
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'] });
  const key = process.env.SCOPE_GCP_BILLING_KEY;
  const poolSkus = new Set(pools.flatMap(p => [...p.skuComponents, ...p.spotComponents].map(part => part.sku)));
  const skus = new Map<string, BillingSku>();
  let token = '';
  do {
    const query = new URLSearchParams({
      currencyCode: 'USD', pageSize: '5000', pageToken: token,
      fields: 'nextPageToken,skus(skuId,description,category/usageType,serviceRegions,pricingInfo(pricingExpression(usageUnit,tieredRates(unitPrice))))',
    });
    const url = 'https://cloudbilling.googleapis.com/v1/services/6F81-5844-456A/skus?' + query;
    type Page = { skus?: BillingSku[]; nextPageToken?: string };
    const data = key
      ? await json<Page>(url, { headers: { 'x-goog-api-key': key } })
      : (await auth.request<Page>({ url, timeout: 30000 })).data;
    for (const sku of data.skus ?? []) {
      if (poolSkus.has(sku.skuId) || componentNames.has(billingProduct(sku.description))) skus.set(sku.skuId, sku);
    }
    token = data.nextPageToken ?? '';
  } while (token);
  return [
    ...discoverGcp(skus.values(), [...new Set([...regions, ...pools.map((p) => p.region)])]),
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
