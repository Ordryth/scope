import { DescribeInstanceTypeOfferingsCommand, DescribeInstanceTypesCommand, EC2Client, RunInstancesCommand } from '@aws-sdk/client-ec2';
import { PricingClient } from '@aws-sdk/client-pricing';
import { ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { expect, test, vi } from 'vitest';
import { awsNotebooks } from '../dist/services/aws-notebooks.js';

test('the AWS catalog follows continuation pages and reports zero quota separately', async () => {
  const type = 'g5.xlarge';
  const ec2 = vi.spyOn(EC2Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof DescribeInstanceTypesCommand) {
      return command.input.NextToken ? { InstanceTypes: [{ InstanceType: type,
        GpuInfo: { Gpus: [{ Name: 'A10G', Count: 1 }], TotalGpuMemoryInMiB: 24576 },
        VCpuInfo: { DefaultVCpus: 4 } }] } : { NextToken: 'specs-page' };
    }
    if (command instanceof DescribeInstanceTypeOfferingsCommand) {
      return command.input.NextToken ? { InstanceTypeOfferings: [{ InstanceType: type }] } : { NextToken: 'offerings-page' };
    }
    throw new Error('Unexpected EC2 command');
  });
  const quotas = vi.spyOn(ServiceQuotasClient.prototype, 'send').mockResolvedValue({ Quota: { Value: 0 } });
  const pricing = vi.spyOn(PricingClient.prototype, 'send').mockImplementation(async command => command.input.NextToken ? {
    PriceList: [JSON.stringify({ product: { attributes: { instanceType: type } }, terms: { OnDemand: {
      compute: { priceDimensions: { hourly: { unit: 'Hrs', pricePerUnit: { USD: '1.006' } } } },
    } } })],
  } : { PriceList: [], NextToken: 'prices-page' });
  const connection = { region: 'us-east-1', availabilityZone: 'us-east-1a',
    roleArn: 'arn:aws:iam::111111111111:role/scope-fixture', externalId: 'workspace' };
  try {
    const result = await awsNotebooks.catalog(connection);
    expect(result).toMatchObject({ gpus: [{ id: type, available: false, hourlyUsd: 1.006,
      unavailable: 'Requires 4 vCPUs. Regional quota is 0.' }], quotas: { g: 0, p: 0 }, emptyReason: null });
    pricing.mockResolvedValue({ PriceList: [] });
    expect(await awsNotebooks.catalog(connection)).toMatchObject({ gpus: [], emptyReason: 'missing-prices' });
    quotas.mockRejectedValue(Object.assign(new Error('private AWS detail'), { name: 'AccessDeniedException' }));
    const report = await awsNotebooks.preflight(connection);
    expect(report).toMatchObject({ checks: { instanceTypes: 'ok', zoneOfferings: 'ok', quotas: 'denied', pricing: 'empty' },
      quotas: null, candidates: [{ id: type, listedInZone: true, hourlyUsd: null, regionalQuota: null }] });
    expect(JSON.stringify(report)).not.toContain('private AWS detail');
    await expect(awsNotebooks.catalog(connection)).rejects.toThrow('private AWS detail');
  } finally {
    ec2.mockRestore();
    pricing.mockRestore();
    quotas.mockRestore();
  }
});

test('EC2 uses the same persisted client token and deadline on create retries', async () => {
  const send = vi.spyOn(EC2Client.prototype, 'send').mockResolvedValue({ Instances: [{ InstanceId: 'i-abcd' }] });
  const session = '3aa08bf3-b0bc-47ba-b55a-11e94da4ab6e';
  const deadline = new Date('2027-01-01T00:30:00Z');
  const connection = { region: 'us-east-1', roleArn: 'arn:aws:iam::111111111111:role/scope-fixture',
    externalId: 'workspace', launchTemplateId: 'lt-abcd', launchTemplateVersion: '1', deadlineShutdown: true };
  try {
    await awsNotebooks.launch(connection, session, 'g5.xlarge', deadline);
    await awsNotebooks.launch(connection, session, 'g5.xlarge', deadline);
    const [first, second] = send.mock.calls.map(([command]) => {
      expect(command).toBeInstanceOf(RunInstancesCommand);
      return command.input;
    });
    expect(first).toEqual(second);
    expect(first.ClientToken).toBe(session);
    expect(first.TagSpecifications[0].Tags).toContainEqual({ Key: 'scope-expiry', Value: String(deadline.getTime() / 1000) });
  } finally {
    send.mockRestore();
  }
});
