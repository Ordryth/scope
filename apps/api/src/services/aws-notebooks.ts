import { randomUUID } from 'node:crypto';
import {
  EC2Client, DescribeInstancesCommand, paginateDescribeInstanceTypes, paginateDescribeInstanceTypeOfferings,
  CreateTagsCommand, RunInstancesCommand, TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { paginateGetProducts, PricingClient } from '@aws-sdk/client-pricing';
import { GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { DescribeInstanceInformationCommand, GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { awsNotebookConnections } from '@scope/db';
import { z } from 'zod';

export const awsNotebookRegions = ['us-east-1', 'us-east-2', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-northeast-1'] as const;
const instanceTypes = ['g5.xlarge', 'g5.2xlarge', 'g5.4xlarge', 'g5.12xlarge', 'p4d.24xlarge'] as const;
export const notebookInstance = z.enum(instanceTypes);
export type NotebookInstance = z.infer<typeof notebookInstance>;
export type NotebookConnection = typeof awsNotebookConnections.$inferSelect;
type Trust = Pick<NotebookConnection, 'account' | 'region' | 'roleArn' | 'externalId'>;
const template = z.object({
  id: z.string().regex(/^lt-[a-f0-9]+$/),
  version: z.string().regex(/^[1-9][0-9]*$/),
  availabilityZone: z.string().regex(/^[a-z0-9-]+$/),
  workstation: z.boolean().default(false),
  deadlineShutdown: z.boolean().default(false),
  sshKeyName: z.string().regex(/^[A-Za-z0-9_.-]{0,255}$/).optional(),
});

export function notebookOperator() {
  const value = process.env.SCOPE_AWS_NOTEBOOK_PRINCIPAL_ARN ?? process.env.SCOPE_TRUSTED_PRINCIPAL;
  return value && /^arn:aws:iam::\d{12}:(role|user)\/[\w+=,.@/-]+$/.test(value) ? value : null;
}

function options(c: Trust) {
  return {
    region: c.region,
    maxAttempts: 2,
    credentials: fromTemporaryCredentials({
      clientConfig: { region: c.region, maxAttempts: 2 },
      params: { RoleArn: c.roleArn, ExternalId: c.externalId, RoleSessionName: 'scope-notebooks', DurationSeconds: 3600 },
    }),
  };
}

async function vcpuQuotas(c: Trust) {
  const quotas = new ServiceQuotasClient(options(c));
  const limit = async (code: string) => {
    try {
      return (await quotas.send(new GetServiceQuotaCommand({
        ServiceCode: 'ec2', QuotaCode: code,
      }))).Quota?.Value ?? 0;
    } catch (error) {
      if (error instanceof Error && error.name === 'NoSuchResourceException') return 0;
      throw error;
    }
  };
  try {
    const [g, p] = await Promise.all([limit('L-DB2E81BA'), limit('L-417A185B')]);
    return { g, p };
  } finally {
    quotas.destroy();
  }
}

async function verify(c: Trust) {
  const customer = new STSClient(options(c));
  const operator = new STSClient({ region: c.region, maxAttempts: 2 });
  const ssm = new SSMClient(options(c));
  try {
    try {
      await operator.send(new AssumeRoleCommand({
        RoleArn: c.roleArn, RoleSessionName: 'scope-notebook-trust-check', ExternalId: randomUUID(),
      }));
      throw Error('AWS trust accepted an unrelated external ID');
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AccessDenied') throw error;
    }
    const identity = await customer.send(new GetCallerIdentityCommand({}));
    if (identity.Account !== c.account) throw Error('AWS account mismatch');
    const [param, quotas] = await Promise.all([
      ssm.send(new GetParameterCommand({ Name: '/scope/notebooks/' + c.externalId + '/launch' })),
      vcpuQuotas(c),
    ]);
    const result = template.parse(JSON.parse(param.Parameter?.Value ?? 'null'));
    if (!result.availabilityZone.startsWith(c.region)) throw Error('AWS stack region mismatch');
    return {
      launchTemplateId: result.id, launchTemplateVersion: result.version, availabilityZone: result.availabilityZone,
      workstation: result.workstation, deadlineShutdown: result.deadlineShutdown, sshKeyName: result.sshKeyName || null, quotas,
    };
  } finally {
    customer.destroy();
    operator.destroy();
    ssm.destroy();
  }
}

async function prices(region: string, types: readonly NotebookInstance[]) {
  const pricing = new PricingClient({ region: 'us-east-1', maxAttempts: 2 });
  try {
    const entries = new Map<string, number>();
    for await (const response of paginateGetProducts({ client: pricing, pageSize: 100, stopOnSameToken: true }, {
      ServiceCode: 'AmazonEC2',
      Filters: [
        ...Object.entries({ regionCode: region, operatingSystem: 'Linux', tenancy: 'Shared',
          preInstalledSw: 'NA', capacitystatus: 'Used', operation: 'RunInstances' })
          .map(([Field, Value]) => ({ Type: 'TERM_MATCH' as const, Field, Value })),
        { Type: 'ANY_OF', Field: 'instanceType', Value: types.join(',') },
      ],
    })) for (const raw of response.PriceList ?? []) {
      const item = JSON.parse(raw) as {
        product: { attributes: { instanceType: string } };
        terms: { OnDemand: Record<string, { priceDimensions: Record<string, {
          unit: string; pricePerUnit: { USD: string };
        }> }> };
      };
      const dimensions = Object.values(item.terms.OnDemand).flatMap(term => Object.values(term.priceDimensions));
      const rate = Number(dimensions.find(dimension => dimension.unit === 'Hrs')?.pricePerUnit.USD);
      if (Number.isFinite(rate) && rate > 0) entries.set(item.product.attributes.instanceType, rate);
    }
    return entries;
  } finally {
    pricing.destroy();
  }
}

async function collectPages<T>(pages: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const page of pages) result.push(page);
  return result;
}

async function inspectCatalog(c: NotebookConnection, instance?: NotebookInstance) {
  const ec2 = new EC2Client(options(c));
  const types = instance ? [instance] : [...instanceTypes];
  try {
    const filters = [{ Name: 'instance-type', Values: types }];
    const pagination = { client: ec2, stopOnSameToken: true };
    const [specPages, offeringPages, quotas, rates] = await Promise.allSettled([
      collectPages(paginateDescribeInstanceTypes(pagination, { Filters: filters })),
      collectPages(paginateDescribeInstanceTypeOfferings(pagination, { LocationType: 'availability-zone',
        Filters: [{ Name: 'location', Values: [c.availabilityZone] }, ...filters] })),
      vcpuQuotas(c),
      prices(c.region, types),
    ]);
    const offered = offeringPages.status === 'fulfilled'
      ? new Set(offeringPages.value.flatMap(page => (page.InstanceTypeOfferings ?? []).map(item => item.InstanceType))) : null;
    const quota = quotas.status === 'fulfilled' ? quotas.value : null;
    const pricesByType = rates.status === 'fulfilled' ? rates.value : null;
    const specs = specPages.status === 'fulfilled' ? specPages.value.flatMap(page => page.InstanceTypes ?? []) : [];
    const candidates = specs.flatMap(spec => {
      const id = spec.InstanceType, gpu = spec.GpuInfo?.Gpus?.[0], vcpus = spec.VCpuInfo?.DefaultVCpus;
      if (!id || !gpu?.Name || !vcpus) return [];
      return [{
        id, name: 'NVIDIA ' + gpu.Name + ((gpu.Count ?? 1) > 1 ? ' × ' + gpu.Count : ''),
        vramGb: Math.round((spec.GpuInfo?.TotalGpuMemoryInMiB ?? 0) / 1024),
        cards: gpu.Count ?? 1, vcpus,
        hourlyUsd: pricesByType?.get(id) ?? null,
        listedInZone: offered?.has(id) ?? null,
        regionalQuota: quota?.[id.startsWith('p') ? 'p' : 'g'] ?? null,
      }];
    });
    return { specPages, offeringPages, quotas, rates, offered, quota, candidates };
  } finally {
    ec2.destroy();
  }
}

const authorizationErrors = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation', 'UnrecognizedClientException']);
function readStatus(result: PromiseSettledResult<unknown>, found = true) {
  if (result.status === 'fulfilled') return found ? 'ok' : 'empty';
  return result.reason instanceof Error && authorizationErrors.has(result.reason.name) ? 'denied' : 'failed';
}

async function preflight(c: NotebookConnection) {
  const { specPages, offeringPages, quotas, rates, offered, quota, candidates } = await inspectCatalog(c);
  return {
    checks: {
      instanceTypes: readStatus(specPages, candidates.length > 0),
      zoneOfferings: readStatus(offeringPages, !!offered?.size),
      quotas: readStatus(quotas),
      pricing: readStatus(rates, rates.status === 'fulfilled' && rates.value.size > 0),
    },
    quotas: quota,
    candidates,
  };
}

async function catalog(c: NotebookConnection, instance?: NotebookInstance) {
  const { specPages, offeringPages, quotas, rates, candidates } = await inspectCatalog(c, instance);
  for (const result of [specPages, offeringPages]) {
    if (result.status === 'rejected') throw result.reason;
  }
  if (quotas.status === 'rejected') throw quotas.reason;
  if (rates.status === 'rejected') throw rates.reason;
  const gpus = candidates.flatMap(({ hourlyUsd, listedInZone, regionalQuota, ...gpu }) => {
    if (hourlyUsd === null || regionalQuota === null) return [];
    const unavailable = !listedInZone ? 'Unavailable in the stack Availability Zone' :
      regionalQuota < gpu.vcpus ? `Requires ${gpu.vcpus} vCPUs. Regional quota is ${regionalQuota}.` : null;
    return [{ ...gpu, region: c.region, hourlyUsd, pricePerSecond: hourlyUsd / 3600, available: !unavailable, unavailable }];
  }).sort((a, b) => a.hourlyUsd - b.hourlyUsd);
  const emptyReason = gpus.length ? null : candidates.length ? 'missing-prices' : 'missing-instance-types';
  return { gpus, quotas: quotas.value, emptyReason };
}

const deadlineTag = (expiresAt: Date) => ({ Key: 'scope-expiry', Value: String(Math.floor(expiresAt.getTime() / 1000)) });

async function launch(c: NotebookConnection, sessionId: string, instanceType: NotebookInstance, expiresAt: Date) {
  const ec2 = new EC2Client(options(c));
  try {
    const result = await ec2.send(new RunInstancesCommand({
      ClientToken: sessionId,
      InstanceType: instanceType,
      LaunchTemplate: { LaunchTemplateId: c.launchTemplateId, Version: c.launchTemplateVersion },
      MinCount: 1, MaxCount: 1,
      TagSpecifications: [{ ResourceType: 'instance', Tags: [
        { Key: 'Name', Value: 'scope-notebook-' + sessionId },
        { Key: 'scope-workspace', Value: c.externalId },
        { Key: 'scope-session', Value: sessionId },
        ...(c.deadlineShutdown ? [deadlineTag(expiresAt)] : []),
      ] }],
    }), { abortSignal: AbortSignal.timeout(30_000) });
    return result.Instances?.[0]?.InstanceId;
  } finally {
    ec2.destroy();
  }
}

async function extendDeadline(c: NotebookConnection, instanceId: string, expiresAt: Date) {
  const ec2 = new EC2Client(options(c));
  try {
    await ec2.send(new CreateTagsCommand({ Resources: [instanceId], Tags: [deadlineTag(expiresAt)] }),
      { abortSignal: AbortSignal.timeout(10_000) });
  } finally {
    ec2.destroy();
  }
}

async function observe(c: NotebookConnection, sessionId: string, instanceId: string | null, checkSsm = true) {
  const ec2 = new EC2Client(options(c));
  try {
    const result = await ec2.send(new DescribeInstancesCommand(instanceId ? { InstanceIds: [instanceId] } : {
      Filters: [
        { Name: 'tag:scope-workspace', Values: [c.externalId] },
        { Name: 'tag:scope-session', Values: [sessionId] },
      ],
    }), { abortSignal: AbortSignal.timeout(15_000) });
    const instances = result.Reservations?.flatMap(item => item.Instances ?? []) ?? [];
    const instance = instances.find(item =>
      item.ClientToken === sessionId && item.Tags?.some(tag => tag.Key === 'scope-session' && tag.Value === sessionId) &&
      item.Tags.some(tag => tag.Key === 'scope-workspace' && tag.Value === c.externalId));
    if (instances.length && !instance) throw Error('EC2 instance ownership was not verified');
    if (!instance?.InstanceId || !/^i-[a-f0-9]+$/.test(instance.InstanceId)) return;
    const id = instance.InstanceId;
    let online = false;
    if (checkSsm && instance.State?.Name === 'running') {
      const ssm = new SSMClient(options(c));
      try {
        const response = await ssm.send(new DescribeInstanceInformationCommand({
          Filters: [{ Key: 'InstanceIds', Values: [id] }],
        }), { abortSignal: AbortSignal.timeout(8_000) });
        online = response.InstanceInformationList?.some(item => item.InstanceId === id && item.PingStatus === 'Online') ?? false;
      } catch {
        // Keep the instance visible and stoppable while Session Manager is unreachable.
      } finally {
        ssm.destroy();
      }
    }
    return { id, state: instance.State?.Name, launchTime: instance.LaunchTime, online };
  } catch (error) {
    if (instanceId && error instanceof Error && error.name === 'InvalidInstanceID.NotFound') return;
    throw error;
  } finally {
    ec2.destroy();
  }
}

async function terminate(c: NotebookConnection, instanceId: string) {
  const ec2 = new EC2Client(options(c));
  try {
    const response = await ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }),
      { abortSignal: AbortSignal.timeout(15_000) });
    return response.TerminatingInstances?.some(item => item.PreviousState?.Name === 'running') ?? false;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'InvalidInstanceID.NotFound') throw error;
    return false;
  } finally {
    ec2.destroy();
  }
}

async function inventory(c: NotebookConnection) {
  const ec2 = new EC2Client(options(c));
  const rows: { id: string; sessionId: string; verified: boolean; terminating: boolean }[] = [];
  try {
    let next: string | undefined;
    do {
      const page = await ec2.send(new DescribeInstancesCommand({ NextToken: next, Filters: [
        { Name: 'tag:scope-workspace', Values: [c.externalId] },
        { Name: 'tag-key', Values: ['scope-session'] },
        { Name: 'instance-state-name', Values: ['pending', 'running', 'shutting-down', 'stopping', 'stopped'] },
      ] }), { abortSignal: AbortSignal.timeout(15_000) });
      for (const instance of page.Reservations?.flatMap(row => row.Instances ?? []) ?? []) {
        const sessionId = instance.Tags?.find(tag => tag.Key === 'scope-session')?.Value;
        if (sessionId && instance.InstanceId && /^i-[a-f0-9]+$/.test(instance.InstanceId)) rows.push({
          id: instance.InstanceId, sessionId, verified: instance.ClientToken === sessionId &&
            !!instance.Tags?.some(tag => tag.Key === 'scope-workspace' && tag.Value === c.externalId),
          terminating: instance.State?.Name === 'shutting-down',
        });
      }
      if (page.NextToken && page.NextToken === next) throw Error('EC2 pagination did not advance');
      next = page.NextToken;
    } while (next);
    return rows;
  } finally {
    ec2.destroy();
  }
}

export const awsNotebooks = { verify, catalog, preflight, launch, observe, terminate, extendDeadline, inventory };
