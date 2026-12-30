import { randomUUID } from 'node:crypto';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DescribeInstanceTypesCommand, EC2Client, type _InstanceType } from '@aws-sdk/client-ec2';
import { GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { and, eq, isNull } from 'drizzle-orm';
import { cloudConnections, type Database } from '@scope/db';
import { ApiError, uuidPart } from '@scope/shared';
import { AwsProvider, configSchema } from './aws-provider.js';

export type Connection = typeof cloudConnections.$inferSelect;
export const immutableImage = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
export function approvedImage(trusted: string[] | undefined, image: string) {
  return immutableImage.test(image) && trusted?.includes(image) === true;
}
export const externalId = (org: string) => 'scope-' + org;
export function awsCredentials(c: Connection): ReturnType<typeof fromTemporaryCredentials> {
  if (c.provider !== 'aws' || !c.roleArn) throw new ApiError('CONFLICT','Expected an AWS role connection');
  return fromTemporaryCredentials({
    clientConfig: { region: c.region },
    params: {
      RoleArn: c.roleArn!,
      ExternalId: externalId(c.orgId),
      RoleSessionName: 'scope-' + c.id,
      DurationSeconds: 3600,
    },
  });
}
export async function executorConfig(c: Connection) {
  const options = { region: c.region, credentials: awsCredentials(c) };
  const sts = new STSClient(options),
    ssm = new SSMClient(options);
  const operator = new STSClient({ region: c.region });
  try {
    try {
      await operator.send(
        new AssumeRoleCommand({
          RoleArn: c.roleArn!,
          RoleSessionName: 'scope-trust-check',
          ExternalId: randomUUID(),
        }),
      );
      throw Error('Role trust does not enforce the workspace external ID');
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'AccessDenied') throw error;
    }
    const identity = await sts.send(new GetCallerIdentityCommand({}));
    if (identity.Account !== c.account) throw Error('Account mismatch');
    const parameter = await ssm.send(new GetParameterCommand({ Name: '/scope/runner/config' }));
    const config = configSchema.parse(JSON.parse(parameter.Parameter?.Value ?? 'null'));
    if (
      config.region !== c.region ||
      !config.pools.every(
        (p) =>
          p.queue.startsWith('arn:aws:batch:' + c.region + ':' + c.account + ':job-queue/') &&
          p.definition.startsWith('arn:aws:batch:' + c.region + ':' + c.account + ':job-definition/') &&
          p.dispatch.startsWith('arn:aws:states:' + c.region + ':' + c.account + ':stateMachine:'),
      )
    )
      throw Error('Invalid execution resources');
    return config;
  } catch {
    throw new ApiError(
      'CONFLICT',
      'Could not verify the AWS role and regional /scope/runner/config. Check the external ID, permissions, and runner stack.',
    );
  } finally {
    operator.destroy();
    sts.destroy();
    ssm.destroy();
  }
}
export async function quotaCheck(
  region: string,
  instance: string,
  spot: boolean,
  credentials?: ReturnType<typeof awsCredentials>,
) {
  if (!/^[gp]\d/.test(instance)) throw new ApiError('CONFLICT', 'Unsupported GPU instance quota family');
  const group = instance.startsWith('g');
  const quotaCode = group ? (spot ? 'L-3819A6DF' : 'L-DB2E81BA') : spot ? 'L-7212CCBC' : 'L-417A185B';
  const options = { region, ...(credentials ? { credentials } : {}) };
  const quotas = new ServiceQuotasClient(options),
    ec2 = new EC2Client(options);
  try {
    const [result, shape] = await Promise.all([
      quotas.send(new GetServiceQuotaCommand({ ServiceCode: 'ec2', QuotaCode: quotaCode })),
      ec2.send(new DescribeInstanceTypesCommand({ InstanceTypes: [instance as _InstanceType] })),
    ]);
    const limit = result.Quota?.Value,
      required = shape.InstanceTypes?.[0]?.VCpuInfo?.DefaultVCpus;
    if (limit === undefined || !required) throw Error('Missing quota information');
    return { limit, required, available: limit >= required, quotaCode };
  } finally {
    quotas.destroy();
    ec2.destroy();
  }
}
type Reader = Pick<Database, 'select'>;
export async function connection(db: Reader, orgId: string, id: string, includeRemoved = false) {
  const [c] = await db
    .select()
    .from(cloudConnections)
    .where(
      and(
        eq(cloudConnections.orgId, orgId),
        eq(cloudConnections.id, id),
        includeRemoved ? undefined : isNull(cloudConnections.removedAt),
      ),
    );
  if (!c) throw new ApiError('NOT_FOUND', 'Cloud connection not found');
  return c;
}
export async function jobProvider(
  db: Reader,
  job: {
    orgId: string;
    connectionId?: string | null;
    connectionConfig?: unknown;
    regionUsed: string | null;
  },
  fallback?: AwsProvider,
) {
  if (!job.connectionId) return fallback?.region ? fallback.region(job.regionUsed) : fallback;
  const c = await connection(db, uuidPart(job.orgId), job.connectionId, true);
  return new AwsProvider(
    configSchema.parse(job.connectionConfig),
    process.env.SCOPE_PUBLIC_ORIGIN,
    awsCredentials(c),
  );
}
