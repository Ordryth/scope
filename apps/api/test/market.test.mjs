import { afterEach, describe, expect, test, vi } from 'vitest';
import { rank } from '../dist/market/router.js';
import { azurePrices, coreweavePrices, discoverGcp, gpuName, lambdaPublicOffers, lambdaPrices } from '../dist/market/feeds.js';
import { launch, observe, release } from '../dist/market/executors.js';
import { kubeJob, observeKubeJob } from '../dist/market/providers/coreweave.js';
import { hostScript } from '../dist/market/launcher.js';

const offer = (provider, hourly, extra = {}) => ({
  id: provider,
  provider,
  hourly,
  spotHourly: null,
  cards: 1,
  gpu: 'a100-80gb',
  vram: 80,
  region: 'west',
  instanceType: 'node',
  availability: 'unknown',
  updatedAt: new Date(),
  ...extra,
});
const pool = (provider, extra = {}) => ({
  id: provider,
  provider,
  region: 'west',
  gpu: 'a100-80gb',
  cards: 1,
  instanceType: 'node',
  coldStartSeconds: 10,
  spot: false,
  registries: ['docker.io'],
  ...extra,
});
const market = { pools: [pool('lambda'), pool('azure'), pool('azure', { id: 'spot', spot: true })] };
const dep = { gpuType: 'auto', gpuCount: 1, minVramGb: 40, timeoutSeconds: 300, containerImage: 'org/model' };
const options = { mode: 'balanced', allowSpot: false };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('CoreWeave tracks the desktop container and the batch init container independently', () => {
  const model = { name: 'model', state: {running: {startedAt:'2026-01-01T00:00:00Z'}} };
  const helper = { ...model, name: 'peer' };
  const interactive = [{status:{initContainerStatuses:[helper],containerStatuses:[model]}}];
  const batch = [{status:{initContainerStatuses:[model],containerStatuses:[helper]}}];
  expect(observeKubeJob('id',{},interactive,true)).toMatchObject({state:'running',start:Date.parse(model.state.running.startedAt)});
  expect(observeKubeJob('id',{},batch)).toMatchObject({state:'running'});
  expect(observeKubeJob('id',{},interactive)).toMatchObject({state:'queued'});
  expect(observeKubeJob('id',{failed:1},[{status:{reason:'Evicted'}}])).toMatchObject({state:'failed',interrupted:true});
});

describe('regional marketplace', () => {
  const sku = (description, usageUnit, usd, region = 'us-central1', usageType = 'OnDemand') => ({
    description, category: { usageType }, serviceRegions: [region],
    pricingInfo: [{ pricingExpression: { usageUnit, tieredRates: [{ unitPrice: {
      units: String(Math.floor(usd)), nanos: Math.round((usd % 1) * 1e9),
    } }] } }],
  });
  test('GCP only publishes complete regional Linux node tariffs', () => {
    const cpu = sku('G2 Instance Core running in Americas', 'h', 0.1);
    const ram = sku('G2 Instance Ram running in Americas', 'GiBy.h', 0.02);
    const gpu = sku('Nvidia L4 GPU attached to VMs running in Americas', 'h', 0.45);
    expect(discoverGcp([gpu], ['us-central1'])).toEqual([]);
    expect(discoverGcp([cpu, ram, gpu], ['us-east1'])).toEqual([]);
    expect(discoverGcp([cpu, ram, gpu], ['us-central1'])).toMatchObject([{ instanceType: 'g2-standard-4', hourly: 1170000, spotHourly: null }]);
  });
  test('A2 Ultra includes mandatory SSD and ignores reserved and DWS rates', () => {
    const parts = [
      sku('A2 Instance Core running in Americas', 'h', 0.031611),
      sku('A2 Instance Ram running in Americas', 'GiBy.h', 0.004237),
      sku('Nvidia Tesla A100 80GB GPU running in Americas', 'h', 3.92808),
      sku('Reserved Nvidia Tesla A100 80GB GPU running in Americas', 'h', 0),
      sku('Nvidia Tesla A100 80GB GPU attached to DWS Defined Duration VMs running in Americas', 'h', 2.2154376),
    ];
    expect(discoverGcp(parts, ['us-central1'])).toEqual([]);
    parts.push(sku('SSD backed Local Storage', 'GiBy.mo', 0.08));
    expect(discoverGcp(parts, ['us-central1'])).toMatchObject([{ gpu: 'a100-80gb', hourly: 5068798 }]);
    parts.push(sku('Nvidia Tesla A100 80GB GPU running in Iowa', 'h', 4.5));
    expect(discoverGcp(parts, ['us-central1'])).toEqual([]);
  });
  test('A4 bills eight Spot slices only in regions that list the machine', () => {
    const parts = [
      sku('A4 Nvidia B200 (1 gpu slice) running in Americas', 'h', 16.11),
      sku('Spot Preemptible A4 Nvidia B200 (1 gpu slice) running in Americas', 'h', 5.7221),
      sku('Spot Preemptible A4 Nvidia B200 (1 gpu slice) running in Zurich', 'h', 5, 'europe-west6', 'Preemptible'),
    ];
    expect(discoverGcp(parts, ['us-central1', 'europe-west6'])).toMatchObject([
      { region: 'us-central1', gpu: 'b200', cards: 8, hourly: null, spotHourly: 45776800, availability: 'unknown' },
    ]);
  });
  test('Lambda submits cloud-init, rediscovers the named VM and releases the allocated ID',async () => {
    vi.stubEnv('LAMBDA_API_KEY','fixture');
    const requests=[];
    vi.stubGlobal('fetch', async (url,options) => {
      requests.push({url,body:options.body ? JSON.parse(options.body) : null});
      if (url.endsWith('/launch')) return globalThis.Response.json({data:{instance_ids:['vm-1']}});
      if (url.endsWith('/instances')) return globalThis.Response.json({data:[{name:'scope-job',id:'vm-1',status:'active'}]});
      return globalThis.Response.json({data:{}});
    });
    const p=pool('lambda',{sshKey:'key'}), model={id:'job',env:{},timeout:10}, uploads={archive:'archive',receipt:'receipt'};
    expect(await launch(p,model,uploads)).toBe('vm-1');
    expect(requests[0].body).toMatchObject({name:'scope-job',region_name:'west',instance_type_name:'node',ssh_key_names:['key']});
    expect(requests[0].body.user_data).toContain('#!/bin/bash');
    expect(await observe(p,model)).toMatchObject({id:'vm-1',state:'running'});
    await release(p,model,'vm-1');
    expect(requests.at(-1).body).toEqual({instance_ids:['vm-1']});
  });
  test('locks a feasible quote and compares the same GPU across clouds', () => {
    const rows = [offer('lambda', 1500000), offer('azure', 3000000), offer('aws', 4500000)];
    const q = rank(rows, market, dep, {}, { ...options, mode: 'cheapest', maxPricePerHour: 2 });
    expect(q.selected.offer.provider).toBe('lambda');
    expect(q.estimates.map((e) => e.eligible)).toEqual([true, false, false]);
    expect(q.vsAws).toBe(66.67);
    expect(q.vsBestAlternative).toBe(50);
    expect(q.selected.estimate.estimatedCostUsd).toBeCloseTo((1.5 * 13) / 3600, 6);
  });
  test('never dispatches to stale, unavailable, unconfigured or incompatible inventory', () => {
    for (const r of [
      offer('gcp', 1),
      offer('lambda', 1, { updatedAt: new Date(0) }),
      offer('lambda', 1, { availability: 'unavailable' }),
      offer('lambda', 1, { cards: 8 }),
      offer('lambda', 1, { vram: 24 }),
    ])
      expect(rank([r], market, dep, {}, options).selected).toBeUndefined();
    for (const constraint of [
      { allowedProviders: ['gcp'] },
      { allowedRegions: ['east'] },
      { maxPricePerHour: 0 },
      { maxCostUsd: 0 },
    ])
      expect(
        rank([offer('lambda', 1000000)], market, dep, {}, { ...options, ...constraint }).selected,
      ).toBeUndefined();
    expect(
      rank(
        [offer('lambda', 1000000)],
        market,
        { ...dep, containerImage: 'private.example/model' },
        {},
        options,
      ).selected,
    ).toBeUndefined();
  });
  test('distinguishes confirmed capacity, spot-only queues and balanced routing', () => {
    const rows = [
      offer('lambda', 3000000, { availability: 'available' }),
      offer('azure', 2400000, { spotHourly: 500000 }),
    ];
    expect(rank(rows, market, dep, {}, { ...options, mode: 'fastest' }).selected.offer.provider).toBe(
      'lambda',
    );
    expect(rank(rows, market, dep, {}, options).selected.offer.provider).toBe('azure');
    expect(
      rank(rows, market, dep, {}, { ...options, mode: 'spot', allowSpot: true }).selected.hourlyMicros,
    ).toBe(500000);
    expect(rank(rows, market, dep, {}, { ...options, mode: 'spot' }).selected).toBeUndefined();
  });
  test('Lambda separates region capacity and whole-node cost', async () => {
    vi.stubEnv('LAMBDA_API_KEY', 'fixture');
    vi.stubGlobal('fetch', async () =>
      globalThis.Response.json({
        data: {
          node: {
            instance_type: {
              name: 'node',
              description: '8x A100 80 GB',
              price_cents_per_hour: 2000,
              specs: { gpus: 8 },
            },
            regions_with_capacity_available: [{ name: 'east' }],
          },
        },
      }),
    );
    const rows = await lambdaPrices([pool('lambda')]);
    expect(rows).toMatchObject([
      { region: 'east', availability: 'available', hourly: 20000000, cards: 8, gpu: 'a100-80gb' },
      { region: 'west', availability: 'unavailable' },
    ]);
  });
  test('Azure separates Linux on-demand and spot rates and excludes Windows', async () => {
    const base = {
      armSkuName: 'Standard_NC4as_T4_v3',
      unitOfMeasure: '1 Hour',
      currencyCode: 'USD',
      effectiveStartDate: '2025-01-01',
      productName: 'Linux',
      skuName: 'NC',
      unitPrice: 1,
    };
    vi.stubGlobal('fetch', async () =>
      globalThis.Response.json({
        Items: [
          base,
          { ...base, skuName: 'NC Spot', unitPrice: 0.25 },
          { ...base, productName: 'Windows', unitPrice: 2 },
        ],
        NextPageLink: null,
      }),
    );
    expect(await azurePrices('eastus')).toMatchObject([
      { hourly: 1000000, spotHourly: 250000, availability: 'unknown' },
    ]);
  });
  test('only the trusted uploader receives signed output access', () => {
    const s = {
      id: 'abc',
      gpu: 'h100',
      image: 'org/model',
      cards: 1,
      env: { SCOPE_JOB_INPUT: '{"x":"a & b"}' },
      timeout: 60,
    };
    const urls = {
      archive: 'https://bucket.test/file?token=secret',
      receipt: 'https://bucket.test/receipt',
      blob: false,
    };
    const job = kubeJob(
      { nodeSelector: { gpu: 'h100' }, coldStartSeconds: 60, uploaderImage: 'uploader' },
      s,
      urls,
    );
    const pod = job.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(JSON.stringify(pod.initContainers)).not.toContain('token=secret');
    expect(pod.containers[0].env[0].value).toBe(urls.archive);
    expect(hostScript(s, urls)).not.toContain(s.env.SCOPE_JOB_INPUT);
  });
});

test('identifies cloud GPU variants without confusing similar model names', () => {
  expect(gpuName('NVIDIA L40S')).toBe('l40s');
  expect(gpuName('Tesla V100-SXM2', 32)).toBe('v100-32gb');
  expect(gpuName('NVIDIA GB200')).toBe('gb200');
  expect(gpuName('RTX PRO Server 6000')).toBe('rtx-pro-6000');
  expect(gpuName('T4g')).toBeUndefined();
});

test('published Lambda quotes use the advertised GPU count without claiming live inventory', () => {
  const offers = lambdaPublicOffers(`<button role="tab" id="size">4x</button>
    <div role="tabpanel" aria-labelledby="size"><table><tr data-plan="NVIDIA A6000">
    <td data-label="VRAM/GPU">48 GB</td><td data-label="PRICE/GPU/HR*">$1.09</td></tr></table></div>`);
  expect(offers).toMatchObject([{gpu:'a6000', cards:4, vram:48, hourly:4360000, availability:'unknown'}]);
});

test('CoreWeave reads card count, memory and both node prices from the same product row', async () => {
  vi.stubGlobal('fetch', async () => new globalThis.Response(`<div class="table-grid">
    <div class="table-v2-cell"><span data-product="node-h100">NVIDIA H100</span></div>
    <div class="table-v2-cell">8</div><div class="table-v2-cell">80</div>
    <div class="instance-price"><span class="item-value">$24.50</span></div>
    <div class="spot-price"><span class="item-value">$10.25</span></div></div>`));
  const offers = await coreweavePrices(new Map([['node-h100', ['test-region']]]));
  expect(offers).toMatchObject([{ gpu: 'h100', cards: 8, vram: 80, region: 'test-region', hourly: 24500000, spotHourly: 10250000 }]);
});
