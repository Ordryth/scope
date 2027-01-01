import { meteredSpotRate } from './aws-spot.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BatchClient, DescribeJobsCommand, TerminateJobCommand, type JobDetail, type JobStatus } from '@aws-sdk/client-batch';
import { CloudWatchLogsClient, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { DescribeExecutionCommand, SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { ReceiveMessageCommand, DeleteMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { desktopConfig } from '@scope/desktop';
import { z } from 'zod';
import { ApiError } from '@scope/shared';
import type { JobState } from '@scope/core';
import type { WorkerCheckpoint } from '../market/checkpoints.js';
import type { batchRuns, deployments } from '@scope/db';

const pool = z.object({ gpu: z.enum(['t4','l4','a10g', 'a100-40gb', 'a100-80gb','h100','h200','v100-16gb','v100-32gb','l40s','b200','b300','rtx-pro-4500','rtx-pro-6000']), vram: z.number().positive(),
  instanceType: z.string().optional(), spot: z.boolean().optional(), coldStartSeconds: z.number().nonnegative().optional(),
  cards: z.number().int().positive(), hourlyMicros: z.number().int().positive(),
  queue: z.string().min(1), definition: z.string().min(1), dispatch: z.string().min(1) });
export const configSchema = z.object({ region: z.string(), registry: z.string(), repository: z.string().optional(), bucket: z.string(), logGroup: z.string(),
  callbackQueue: z.string().url(), callbackEndpoint: z.string().url(),
  spotCheckpointRecovery: z.boolean().optional(),
  firstJobImage:z.string().max(512).regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/).nullish(),
  desktop: desktopConfig.optional(),
  trustedImages:z.array(z.string()).optional(),
  pools: z.array(pool).nonempty() });
type Config = z.infer<typeof configSchema>;
type Deployment = typeof deployments.$inferSelect;
type Run = typeof batchRuns.$inferSelect;
export type DispatchResult = { id: string } | { error: string } | undefined;
export interface ComputeProvider {
  submit(run: Run): Promise<DispatchResult>;
  status(id: string): Promise<JobDetail>;
  cancel(id: string): Promise<void>;
  logs(stream: string, limit?:number): Promise<string>;
}
const states: Record<JobStatus, JobState> = {
  SUBMITTED: 'queued', PENDING: 'queued', RUNNABLE: 'queued', STARTING: 'queued',
  RUNNING: 'running', SUCCEEDED: 'completed', FAILED: 'failed',
};
export function scopeState(status: JobStatus) { return states[status]; }

export function meteredMs(detail: JobDetail, cards: number) {
  const attempts = detail.attempts?.length ? detail.attempts : [detail];
  return attempts.reduce((total, a) =>
    total + BigInt(a.startedAt && a.stoppedAt ? Math.max(0, a.stoppedAt - a.startedAt) : 0), 0n) * BigInt(cards);
}

export class AwsProvider implements ComputeProvider {
  readonly additionalRegions:AwsProvider[]=[];
  region(name:string|null){return this.config.region===name ? this : this.additionalRegions.find(a=>a.config.region===name);}
  private readonly batch: BatchClient;
  private readonly sfn: SFNClient;
  private readonly cloudwatch: CloudWatchLogsClient;
  private readonly sqs: SQSClient;
  readonly s3: S3Client;
  constructor(readonly config: Config, readonly callbackOrigin?: string, private readonly credentials?: import('@aws-sdk/client-batch').BatchClientConfig['credentials']) {
    const options = { region: config.region, maxAttempts: 3, ...(credentials ? {credentials} : {}) };
    this.sqs = new SQSClient(options);
    this.batch = new BatchClient(options);
    this.sfn = new SFNClient(options);
    this.cloudwatch = new CloudWatchLogsClient(options);
    this.s3 = new S3Client(options);
    if (callbackOrigin && new URL(callbackOrigin).protocol !== 'https:') throw new Error('SCOPE_CALLBACK_ORIGIN requires HTTPS');
  }

  spotRate(detail: JobDetail, instance: string, cardsPerHost: number) {
    return meteredSpotRate(this.config.region, this.credentials, detail, instance, cardsPerHost);
  }

  selectPool(d: Deployment) {
    const match = this.config.pools.filter(p => !p.spot && (!d.gpuType || d.gpuType === 'auto' || d.gpuType === p.gpu)
      && p.vram >= (d.minVramGb ?? 0) && p.cards >= d.gpuCount).sort((a,b) => a.hourlyMicros - b.hourlyMicros)[0];
    if (!match) throw new ApiError('CONFLICT', 'No configured AWS queue satisfies the GPU type, count and VRAM request');
    return match;
  }

  prepare(id: string, d: Deployment, input: Record<string, unknown>, priority: number, chosen = this.selectPool(d),checkpoint?:WorkerCheckpoint,ordinal=1, command?: string[]) {
    const callbackToken = randomUUID();
    const env = {
      SCOPE_JOB_ID: id, SCOPE_ORG_ID: d.orgId, SCOPE_GPU_TYPE: chosen.gpu, SCOPE_GPU_COUNT: String(d.gpuCount),
      SCOPE_REGISTRY: this.config.registry, SCOPE_JOB_INPUT: JSON.stringify(input),
      ...(checkpoint ? {SCOPE_CHECKPOINT:JSON.stringify(checkpoint)} : {}),
      SCOPE_DEPLOYMENT: JSON.stringify({ id: d.id, containerImage: d.containerImage, command, envVars: d.envVars, timeoutSeconds: d.timeoutSeconds }),
      ...(this.callbackOrigin ? { SCOPE_CALLBACK_URL: new URL('/v1/jobs/job_' + id + '/batch-completion', this.callbackOrigin).href,
        SCOPE_CALLBACK_TOKEN: callbackToken } : { SCOPE_CALLBACK_ENDPOINT: this.config.callbackEndpoint, SCOPE_CALLBACK_TOKEN: callbackToken }),
    };
    const request = {
      JobName: 'scope-' + id + (ordinal>1?'-'+ordinal:''), JobQueue: chosen.queue, JobDefinition: chosen.definition,
      ...(chosen.spot ? {RetryStrategy:{Attempts:1}} : {}),
      ShareIdentifier: d.orgId.replaceAll('-', ''), SchedulingPriorityOverride: 100 - priority,
      Tags: { ScopeQueue: chosen.queue },
      Timeout: { AttemptDurationSeconds: Math.max(60, d.timeoutSeconds) },
      ContainerOverrides: { Environment: Object.entries(env).map(([Name, Value]) => ({ Name, Value })),
        ResourceRequirements: [{ Type: 'GPU', Value: String(d.gpuCount) }] },
    };
    if (Buffer.byteLength(JSON.stringify(request)) > 24000) throw new ApiError('BAD_REQUEST', 'Batch submission exceeds 24 KiB; pass larger inputs by reference');
    return { request, callbackToken, dispatchArn: chosen.dispatch, hourlyMicros: chosen.hourlyMicros, jobId: id };
  }

  // Standard workflows persist the non-idempotent Batch SubmitJob response, including
  // across a crash between remote acceptance and our database transaction committing.
  private dispatchName(run: Pick<Run,'jobId'|'request'>) {
    const remote=(run.request as {JobName?:string}).JobName;
    return remote?.startsWith('scope-') ? 'job-'+remote.slice(6) : 'job-'+run.jobId;
  }

  async lookupDispatch(run: Pick<Run,'jobId'|'request'|'dispatchArn'>):Promise<DispatchResult|null> {
    const arn=run.dispatchArn.replace(':stateMachine:', ':execution:')+':'+this.dispatchName(run);
    let execution;
    try { execution = await this.sfn.send(new DescribeExecutionCommand({ executionArn: arn })); }
    catch (error) {
      if (error instanceof Error && error.name === 'ExecutionDoesNotExist') return null;
      throw error;
    }
    if (execution.status === 'RUNNING') return;
    if (execution.status !== 'SUCCEEDED') return { error: ('Batch submission failed: ' + (execution.cause ?? execution.error ?? execution.status)).replaceAll('\x00', '').slice(0, 2000) };
    return {id:z.object({JobId:z.string().uuid()}).parse(JSON.parse(execution.output!)).JobId};
  }

  async submit(run: Pick<Run,'jobId'|'request'|'dispatchArn'>):Promise<DispatchResult> {
    const result=await this.lookupDispatch(run);
    if(result!==null)return result;
    try {
      await this.sfn.send(new StartExecutionCommand({stateMachineArn:run.dispatchArn,name:this.dispatchName(run),input:JSON.stringify(run.request)}));
    } catch(error) {
      if (!(error instanceof Error) || error.name!=='ExecutionAlreadyExists')throw error;
    }
  }
  async status(id: string) {
    const response = await this.batch.send(new DescribeJobsCommand({ jobs: [id] }));
    if (!response.jobs?.[0]) throw new Error('Batch job unavailable: ' + id);
    return response.jobs[0];
  }
  async cancel(id: string,reason='Cancelled by SCOPE user') {
    await this.batch.send(new TerminateJobCommand({ jobId: id, reason }));
  }
  async logPage(stream: string, token?: string, endTime?: number) {
    try {
      const page = await this.cloudwatch.send(new GetLogEventsCommand({ logGroupName: this.config.logGroup,
        logStreamName: stream, startFromHead: true, nextToken: token, endTime, limit: 200 }));
      return { messages: (page.events ?? []).map(event => event.message ?? ''), token: page.nextForwardToken };
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'ResourceNotFoundException') throw error;
      return { messages: [], token };
    }
  }
  async logs(stream: string, limit = 20) {
    const page = await this.cloudwatch.send(new GetLogEventsCommand({ logGroupName: this.config.logGroup,
      logStreamName: stream, startFromHead: false, limit }));
    return (page.events ?? []).map(e => e.message).join('\n').replaceAll('\0', '').slice(-2000);
  }
  async artifact(key: string) {
    const info = await this.s3.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
    return { size: info.ContentLength ?? 0, checksum: info.Metadata?.sha256 ?? '',
      gpu: info.Metadata?.gpu, count: Number(info.Metadata?.count) };
  }
  download(key: string, bucket = this.config.bucket) {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: bucket, Key: key,
      ResponseContentDisposition: 'attachment; filename="output.tar"' }), { expiresIn: 86400 });
  }
  async callbacks(onMessage: (jobId: string, token: string) => Promise<void>) {
    const QueueUrl = this.config.callbackQueue;
    const page = await this.sqs.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 }));
    for (const msg of page.Messages ?? []) {
      const body = z.object({ jobId: z.string().uuid(), token: z.string().uuid() }).parse(JSON.parse(msg.Body!));
      await onMessage(body.jobId, body.token);
      await this.sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: msg.ReceiptHandle }));
    }
  }
  close() { for(const a of this.additionalRegions)a.close();this.sqs.destroy(); this.batch.destroy(); this.sfn.destroy(); this.s3.destroy(); this.cloudwatch.destroy(); }
}

export function configuredProvider() {
  if (!process.env.SCOPE_AWS_CONFIG_FILE) return;
  const raw = readFileSync(process.env.SCOPE_AWS_CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
  const config=JSON.parse(raw);
  const providers=z.array(configSchema).nonempty().parse(Array.isArray(config)?config:[config]).map(c=>new AwsProvider(c,process.env.SCOPE_CALLBACK_ORIGIN));
  const [primary,...others]=providers;
  if(new Set(providers.map(p=>p.config.region)).size!==providers.length) throw new Error('Duplicate AWS execution region');
  primary!.additionalRegions.push(...others);return primary!;
}
