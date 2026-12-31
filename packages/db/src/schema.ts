import { sql } from 'drizzle-orm';
import {
  boolean, bigint, index, check, decimal, foreignKey, integer, jsonb, pgTable, text,
  timestamp, unique, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').defaultRandom().primaryKey();
const time = (name: string) => timestamp(name, { withTimezone: true });

/** Tenants that own deployments, jobs, users and API keys. */
export const organizations = pgTable('organizations', {
  id: id(),
  name: varchar('name', { length: 255 }).notNull(),
  plan: varchar('plan', { length: 50, enum: ['free', 'pro', 'enterprise'] }).default('free').notNull(),
  gpuPreferences: jsonb('gpu_preferences').$type<Record<string, unknown>>(),
  requiresConnection: boolean('requires_connection').default(false).notNull(),
  credits: integer('credits').default(0).notNull(),
  createdAt: time('created_at').defaultNow().notNull(),
  updatedAt: time('updated_at'),
}, t => [
  check('organizations_plan', sql`${t.plan} in ('free', 'pro', 'enterprise')`),
]);

const orgId = () => uuid('org_id').notNull().references(() => organizations.id);

/** Organization membership and globally unique email addresses. */
export const users = pgTable('users', {
  id: id(),
  orgId: orgId(),
  identitySubject: text('identity_subject').unique(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  name: varchar('name', { length: 255 }),
  role: varchar('role', { length: 50, enum: ['owner', 'admin', 'member'] }).default('member').notNull(),
  createdAt: time('created_at').defaultNow().notNull(),
}, t => [
  unique('users_org_id_id').on(t.orgId, t.id),
  check('users_role', sql`${t.role} in ('owner', 'admin', 'member')`),
]);

/** API credentials with an indexed token digest or a versioned local seed verifier. */
export const apiKeys = pgTable('api_keys', {
  id: id(),
  userId: uuid('user_id'),
  orgId: orgId(),
  name: varchar('name', { length: 255 }),
  keyPrefix: varchar('key_prefix', { length: 10 }),
  keyHash: varchar('key_hash', { length: 255 }).notNull(),
  scopes: text('scopes').array(),
  lastUsedAt: time('last_used_at'),
  expiresAt: time('expires_at'),
  createdAt: time('created_at').defaultNow().notNull(),
}, t => [index('api_keys_hash_idx').on(t.keyHash),
  foreignKey({ name: 'api_keys_user_fk', columns: [t.orgId, t.userId], foreignColumns: [users.orgId, users.id] }),
]);

export const loginFlows = pgTable('login_flows', {
  state: text('state').primaryKey(), verifier: text('verifier').notNull(), nonce: text('nonce').notNull(),
  returnTo: text('return_to').notNull(), expiresAt: time('expires_at').notNull(),
});
/** Local bootstrap requests awaiting an authenticated lookup in a pre-existing key index. */
export const localSeedEnrollments = pgTable('local_seed_enrollments', {
  verifier: text('verifier').primaryKey(),
  candidateIds: uuid('candidate_ids').array().notNull(),
});
export const browserSessions = pgTable('browser_sessions', {
  digest: text('digest').primaryKey(), userId: uuid('user_id').notNull().references(() => users.id),
  expiresAt: time('expires_at').notNull(),
});
export const cloudConnections = pgTable('cloud_connections', {
  id: id(), orgId: orgId(), name: text('name').notNull(), roleArn: text('role_arn'),
  provider: text('provider').default('aws').notNull(), runnerDigest: text('runner_digest'), runnerProfile: jsonb('runner_profile'),
  region: text('region').notNull(), account: text('account').notNull(),
  status: text('status').default('pending').notNull(), testedAt: time('tested_at'), removedAt: time('removed_at'),
}, t => [unique('connections_tenant_id').on(t.orgId,t.id)]);

export const desktopTemplates = pgTable('desktop_templates', {
  id: text('id').primaryKey(), name: text('name').notNull(), description: text('description').notNull(),
  apps: text('apps').array().notNull(), minVramGb: integer('min_vram_gb').notNull(), minDiskGb: integer('min_disk_gb').notNull(),
});
export const desktopGateways = pgTable('desktop_gateways', {
  connectionId: uuid('connection_id').primaryKey().references(() => cloudConnections.id),
  origin: text('origin').notNull(), tokenDigest: text('token_digest').notNull(), runnerId: uuid('runner_id'),
  offers: jsonb('offers'), seenAt: time('seen_at'),
});
export const desktopSessions = pgTable('desktop_sessions', {
  id: id(), orgId: orgId(), userId: uuid('user_id').notNull(), connectionId: uuid('connection_id').notNull(),
  templateId: text('template_id').notNull().references(() => desktopTemplates.id),
  provider: text('provider').notNull(), region: text('region').notNull(), instanceType: text('instance_type').notNull(),
  gpuType: text('gpu_type').notNull(), cards: integer('cards').notNull(), hourlyUsd: decimal('hourly_usd', {precision:12,scale:6}).notNull(),
  status: text('status').notNull().default('pending'), error: text('error'), idleMinutes: integer('idle_minutes').notNull(),
  createdAt: time('created_at').defaultNow().notNull(), expiresAt: time('expires_at').notNull(),
  startedAt: time('started_at'), stoppedAt: time('stopped_at'), lastActivityAt: time('last_activity_at'),
  ticketDigest: text('ticket_digest'), ticketExpiresAt: time('ticket_expires_at'),
}, t => [
  foreignKey({name:'desktop_session_connection_fk',columns:[t.orgId,t.connectionId],foreignColumns:[cloudConnections.orgId,cloudConnections.id]}),
  foreignKey({columns:[t.orgId,t.userId],foreignColumns:[users.orgId,users.id]}),
  uniqueIndex('desktop_active_user').on(t.orgId,t.userId).where(sql`${t.status} in ('pending','provisioning','starting','running','stopping')`),
  index('desktop_by_gateway').on(t.connectionId,t.status),
  check('desktop_state',sql`${t.status} in ('pending','provisioning','starting','running','stopping','stopped','failed')`),
]);

/** Container configuration and capacity limits for a tenant deployment. */
export const deployments = pgTable('deployments', {
  id: id(),
  orgId: orgId(),
  name: varchar('name', { length: 255 }).notNull(),
  slug: varchar('slug', { length: 255 }).notNull(),
  containerImage: text('container_image').notNull(),
  gpuType: varchar('gpu_type', { length: 50, enum: ['auto', 't4', 'l4', 'a10', 'a10g', 'a100-40gb', 'a100-80gb', 'h100', 'h200', 'p4', 'v100-16gb', 'v100-32gb', 'l40', 'l40s', 'b200', 'b300', 'gb200', 'gb300', 'rtx-pro-4500', 'rtx-pro-6000', 'gh200', 'h100-nvl', 'a6000', 'quadro-rtx-6000'] }),
  minVramGb: integer('min_vram_gb'),
  gpuCount: integer('gpu_count').default(1).notNull(),
  minWorkers: integer('min_workers').default(0).notNull(),
  maxWorkers: integer('max_workers').default(10).notNull(),
  timeoutSeconds: integer('timeout_seconds').default(300).notNull(),
  envVars: jsonb('env_vars').$type<Record<string, string>>(),
  config: jsonb('config'),
  status: varchar('status', { length: 20, enum: ['active', 'paused', 'deleted'] }).default('active').notNull(),
  createdAt: time('created_at').defaultNow().notNull(),
  updatedAt: time('updated_at'),
}, t => [
  uniqueIndex('deployments_active_org_slug').on(t.orgId, t.slug).where(sql`${t.status} <> 'deleted'`),
  unique('deployments_org_id_id').on(t.orgId, t.id),
  check('deployments_gpu_type', sql`${t.gpuType} in ('auto','t4','l4','a10','a10g','a100-40gb','a100-80gb','h100','h200','p4','v100-16gb','v100-32gb','l40','l40s','b200','b300','gb200','gb300','rtx-pro-4500','rtx-pro-6000','gh200','h100-nvl','a6000','quadro-rtx-6000')`),
  check('deployments_status', sql`${t.status} in ('active', 'paused', 'deleted')`),
]);

/** Provider instances assigned to a deployment. */
export const workers = pgTable('workers', {
  id: id(),
  orgId: orgId(),
  deploymentId: uuid('deployment_id').notNull(),
  provider: varchar('provider', { length: 50, enum: ['local', 'aws', 'gcp', 'azure', 'k8s'] }).notNull(),
  providerJobId: varchar('provider_job_id', { length: 255 }),
  instanceId: varchar('instance_id', { length: 255 }),
  instanceType: varchar('instance_type', { length: 50 }),
  gpuType: varchar('gpu_type', { length: 50 }),
  region: varchar('region', { length: 50 }),
  status: varchar('status', { length: 20, enum: ['provisioning', 'starting', 'ready', 'busy', 'stopping', 'terminated', 'failed'] }).default('provisioning').notNull(),
  ipAddress: varchar('ip_address', { length: 50 }),
  createdAt: time('created_at').defaultNow().notNull(),
  readyAt: time('ready_at'),
  lastHeartbeat: time('last_heartbeat'),
  terminatedAt: time('terminated_at'),
}, t => [
  foreignKey({
    name: 'workers_deployment_fk',
    columns: [t.orgId, t.deploymentId],
    foreignColumns: [deployments.orgId, deployments.id],
  }),
  unique('workers_org_deployment_id').on(t.orgId, t.deploymentId, t.id),
  check('workers_provider', sql`${t.provider} in ('local', 'aws', 'gcp', 'azure', 'k8s')`),
  check('workers_status', sql`${t.status} in ('provisioning', 'starting', 'ready', 'busy', 'stopping', 'terminated', 'failed')`),
]);

/** Job requests, execution metadata and results. */
export const jobs = pgTable('jobs', {
  id: id(),
  submissionKey: varchar('submission_key', { length: 128 }),
  submissionHash: varchar('submission_hash', { length: 64 }),
  orgId: orgId(),
  deploymentId: uuid('deployment_id').notNull(),
  connectionId: uuid('connection_id'),
  connectionConfig: jsonb('connection_config'),
  providerState: text('provider_state'), statusReason: text('status_reason'), providerUpdatedAt: time('provider_updated_at'),
  reservedUsd: decimal('reserved_usd', { precision: 16, scale: 6 }),
  workerId: uuid('worker_id'),
  status: varchar('status', { length: 20, enum: ['pending', 'queued', 'running', 'interrupted', 'completed', 'failed', 'cancelled'] }).default('pending').notNull(),
  executionMode: varchar('execution_mode', { length: 20 }).default('balanced').notNull(),
  options: jsonb('options'),
  providerUsed: varchar('provider_used', { length: 50 }),
  regionUsed: varchar('region_used', { length: 50 }),
  costBreakdown: jsonb('cost_breakdown'),
  placement: jsonb('placement').$type<{
    provider: string; region: string; gpu: string; instanceType: string; spot: boolean;
    priceBasis?: 'regional-spot-quote' | 'zonal-spot-history'; hostCards?: number; demandMicros?: number;
    pricePerHour: number; quotedAt: string; vsAws: number | null; vsBestAlternative: number | null;
  }>(),
  priority: integer('priority').default(10).notNull(),
  input: jsonb('input'),
  output: jsonb('output'),
  outputUrl: text('output_url'),
  error: text('error'),
  errorCode: varchar('error_code', { length: 50 }),
  attempt: integer('attempt').default(1).notNull(),
  executionRateCents: integer('execution_rate_cents'),
  executionGpuCount: integer('execution_gpu_count'),
  executionToken: uuid('execution_token'),
  attemptStartedAt: time('attempt_started_at'),
  maxAttempts: integer('max_attempts').default(4).notNull(),
  gpuTypeUsed: varchar('gpu_type_used', { length: 50 }),
  gpuMs: bigint('gpu_ms', { mode: 'bigint' }),
  costUsd: decimal('cost_usd', { precision: 16, scale: 6 }),
  webhookUrl: text('webhook_url'),
  createdAt: time('created_at').defaultNow().notNull(),
  queuedAt: time('queued_at'),
  startedAt: time('started_at'),
  completedAt: time('completed_at'),
}, t => [
  foreignKey({
    name: 'jobs_deployment_fk',
    columns: [t.orgId, t.deploymentId],
    foreignColumns: [deployments.orgId, deployments.id],
  }),
  foreignKey({
    name: 'jobs_worker_fk',
    columns: [t.orgId, t.deploymentId, t.workerId],
    foreignColumns: [workers.orgId, workers.deploymentId, workers.id],
  }),
  foreignKey({name:'jobs_connection_fk',columns:[t.orgId,t.connectionId],foreignColumns:[cloudConnections.orgId,cloudConnections.id]}),
  uniqueIndex('jobs_org_submission_key').on(t.orgId, t.submissionKey).where(sql`${t.submissionKey} is not null`),
  unique('jobs_org_id_id').on(t.orgId, t.id),
  check('jobs_priority', sql`${t.priority} between 1 and 100`),
  check('jobs_status', sql`${t.status} in ('pending', 'queued', 'running', 'interrupted', 'completed', 'failed', 'cancelled')`),
]);

/** Storage locations and integrity metadata for job results. */
export const outputs = pgTable('outputs', {
  id: id(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  storageProvider: varchar('storage_provider', { length: 50, enum: ['local', 's3', 'gcs', 'blob'] }),
  storagePath: text('storage_path').notNull(),
  contentType: varchar('content_type', { length: 100 }),
  sizeBytes: bigint('size_bytes', { mode: 'bigint' }),
  checksum: varchar('checksum', { length: 64 }),
  createdAt: time('created_at').defaultNow().notNull(),
  expiresAt: time('expires_at'),
}, t => [
  check('outputs_storage_provider', sql`${t.storageProvider} in ('local', 's3', 'gcs', 'blob')`),
]);

/** Metered GPU time and cost attributed to a job and its tenant. */
export const usageRecords = pgTable('usage_records', {
  id: id(),
  orgId: orgId(),
  jobId: uuid('job_id').notNull(),
  gpuType: varchar('gpu_type', { length: 50 }),
  provider: varchar('provider', { length: 50 }),
  gpuSeconds: integer('gpu_seconds'),
  costUsd: decimal('cost_usd', { precision: 16, scale: 6 }),
  cloudCostUsd: decimal('cloud_cost_usd', { precision: 16, scale: 6 }),
  scopeFeeUsd: decimal('scope_fee_usd', { precision: 16, scale: 6 }),
  recordedAt: time('recorded_at').defaultNow().notNull(),
}, t => [
  foreignKey({
    name: 'usage_records_job_fk',
    columns: [t.orgId, t.jobId],
    foreignColumns: [jobs.orgId, jobs.id],
  }),
]);

/** Durable queue synchronization requests, committed with the job change. */
export const queueOutbox = pgTable('queue_outbox', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id),
  createdAt: time('created_at').defaultNow().notNull(),
});

/** Durable AWS submission and polling cursor, independent of API process lifetime. */
export const batchRuns = pgTable('batch_runs', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  request: jsonb('request').notNull(),
  dispatchArn: text('dispatch_arn').notNull(),
  batchId: text('batch_id').unique(),
  callbackToken: uuid('callback_token').notNull(),
  hourlyMicros: integer('hourly_micros').notNull(),
  cancelRequested: boolean('cancel_requested').default(false).notNull(),
  nextPollAt: time('next_poll_at').defaultNow(),
}, t => [index('batch_runs_poll_idx').on(t.nextPollAt)]);

/** Regional USD microdollars per full instance-hour. Unknown inventory is explicit. */
export const gpuOffers = pgTable('gpu_offers', {
  id: text('id').primaryKey(), provider: text('provider').notNull(), region: text('region').notNull(),
  gpu: text('gpu').notNull(), vram: integer('vram').notNull(), cards: integer('cards').notNull(),
  instanceType: text('instance_type').notNull(), hourly: integer('hourly'), spotHourly: integer('spot_hourly'),
  availability: text('availability').notNull(), source: text('source').notNull(),
  updatedAt: time('updated_at').notNull(),
}, t => [index('gpu_offers_gpu').on(t.gpu)]);

/** Scheduler observations expire independently of retail tariffs. */
export const poolInventory = pgTable('pool_inventory', {
  poolId: text('pool_id').primaryKey(), availability: text('availability').notNull(), observedAt: time('observed_at').notNull(),
});

export const runnerTasks = pgTable('runner_tasks', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  connectionId: uuid('connection_id').notNull().references(() => cloudConnections.id),
  logTail: text('log_tail'),
  spec: jsonb('spec').notNull(),
  cancelRequested: boolean('cancel_requested').default(false).notNull(),
  downloadPending: boolean('download_pending').default(false).notNull(),
  downloadUrl: text('download_url'), downloadUpdatedAt: time('download_updated_at'),
}, t => [index('runner_tasks_connection').on(t.connectionId)]);

export const cloudRuns = pgTable('cloud_runs', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  logTail: text('log_tail'),
  poolId: text('pool_id').notNull(), spec: jsonb('spec').notNull(), remoteId: text('remote_id'),
  dispatchAt: time('dispatch_at'), cancelRequested: boolean('cancel_requested').default(false).notNull(),
  nextPollAt: time('next_poll_at').defaultNow(),
}, t => [index('cloud_runs_poll').on(t.nextPollAt)]);

export type CheckpointStore = { provider:'s3'|'gcs'|'blob'; bucket:string; region?:string; account?:string };
export const jobPlans = pgTable('job_plans', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id,{onDelete:'cascade'}),
  deployment: jsonb('deployment').$type<typeof deployments.$inferSelect>().notNull(),
  nextAt: time('next_at'), deadline: time('deadline'), sweepAt:time('sweep_at'),
}, t=>[index('job_plans_due').on(t.nextAt)]);

export const spotAttempts = pgTable('spot_attempts', {
  id: id(), jobId:uuid('job_id').notNull().references(()=>jobs.id,{onDelete:'cascade'}),
  ordinal:integer('ordinal').notNull(), provider:text('provider').notNull(), region:text('region').notNull(), gpu:text('gpu').notNull(),
  spot:boolean('spot').notNull(), hourlyMicros:integer('hourly_micros').notNull(), demandMicros:integer('demand_micros'),
  store:jsonb('store').$type<CheckpointStore>().notNull(), resumedFrom:text('resumed_from'),
  createdAt:time('created_at').defaultNow().notNull(), endedAt:time('ended_at'), outcome:text('outcome'),
  gpuMs:bigint('gpu_ms',{mode:'bigint'}), reason:text('reason'),
},t=>[unique('spot_attempt_ordinal').on(t.jobId,t.ordinal),index('spot_attempt_history').on(t.provider,t.region,t.createdAt)]);

export const spotSamples = pgTable('spot_samples',{
  offerId:text('offer_id').notNull(), sampledAt:time('sampled_at').notNull(), hourly:integer('hourly').notNull(),
},t=>[unique('spot_sample_time').on(t.offerId,t.sampledAt),index('spot_sample_age').on(t.sampledAt)]);

/** Published on-demand cloud prices, stored in integer US cents per GPU hour. */
export const gpuPrices = pgTable('gpu_prices', {
  gpuType: varchar('gpu_type', { length: 50 }).primaryKey(),
  displayName: text('display_name').notNull(),
  vramGb: integer('vram_gb').notNull(),
  hourlyCents: integer('hourly_cents').notNull(),
});

/** Terminal notifications committed atomically with local execution results. */
export const webhookOutbox = pgTable('webhook_outbox', {
  jobId: uuid('job_id').primaryKey().references(() => jobs.id, { onDelete: 'cascade' }),
  attempts: integer('attempts').default(0).notNull(),
  nextAt: time('next_at').defaultNow().notNull(),
});
