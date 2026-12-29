import { sql } from 'drizzle-orm';
import {
  bigint, check, decimal, foreignKey, integer, jsonb, pgTable, text,
  timestamp, unique, uuid, varchar,
} from 'drizzle-orm/pg-core';

const id = () => uuid('id').defaultRandom().primaryKey();
const time = (name: string) => timestamp(name, { withTimezone: true });

/** Tenants that own deployments, jobs, users and API keys. */
export const organizations = pgTable('organizations', {
  id: id(),
  name: varchar('name', { length: 255 }).notNull(),
  plan: varchar('plan', { length: 50, enum: ['free', 'pro', 'enterprise'] }).default('free').notNull(),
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
  email: varchar('email', { length: 255 }).notNull().unique(),
  name: varchar('name', { length: 255 }),
  role: varchar('role', { length: 50, enum: ['owner', 'admin', 'member'] }).default('member').notNull(),
  createdAt: time('created_at').defaultNow().notNull(),
}, t => [
  check('users_role', sql`${t.role} in ('owner', 'admin', 'member')`),
]);

/** API credentials stored by prefix and SHA-256 digest. */
export const apiKeys = pgTable('api_keys', {
  id: id(),
  orgId: orgId(),
  name: varchar('name', { length: 255 }),
  keyPrefix: varchar('key_prefix', { length: 10 }),
  keyHash: varchar('key_hash', { length: 255 }).notNull(),
  scopes: text('scopes').array(),
  lastUsedAt: time('last_used_at'),
  expiresAt: time('expires_at'),
  createdAt: time('created_at').defaultNow().notNull(),
});

/** Container configuration and capacity limits for a tenant deployment. */
export const deployments = pgTable('deployments', {
  id: id(),
  orgId: orgId(),
  name: varchar('name', { length: 255 }).notNull(),
  slug: varchar('slug', { length: 255 }).notNull(),
  containerImage: text('container_image').notNull(),
  gpuType: varchar('gpu_type', { length: 50, enum: ['auto', 'a10g', 'a100', 'h100', 'l4'] }),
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
  unique('deployments_org_slug').on(t.orgId, t.slug),
  unique('deployments_org_id_id').on(t.orgId, t.id),
  check('deployments_gpu_type', sql`${t.gpuType} in ('auto', 'a10g', 'a100', 'h100', 'l4')`),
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
  orgId: orgId(),
  deploymentId: uuid('deployment_id').notNull(),
  workerId: uuid('worker_id'),
  status: varchar('status', { length: 20, enum: ['pending', 'queued', 'running', 'completed', 'failed', 'cancelled'] }).default('pending').notNull(),
  priority: integer('priority').default(10).notNull(),
  input: jsonb('input'),
  output: jsonb('output'),
  outputUrl: text('output_url'),
  error: text('error'),
  errorCode: varchar('error_code', { length: 50 }),
  attempt: integer('attempt').default(1).notNull(),
  maxAttempts: integer('max_attempts').default(3).notNull(),
  gpuTypeUsed: varchar('gpu_type_used', { length: 50 }),
  gpuMs: bigint('gpu_ms', { mode: 'bigint' }),
  costUsd: decimal('cost_usd', { precision: 10, scale: 6 }),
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
  unique('jobs_org_id_id').on(t.orgId, t.id),
  check('jobs_priority', sql`${t.priority} between 1 and 100`),
  check('jobs_status', sql`${t.status} in ('pending', 'queued', 'running', 'completed', 'failed', 'cancelled')`),
]);

/** Storage locations and integrity metadata for job results. */
export const outputs = pgTable('outputs', {
  id: id(),
  jobId: uuid('job_id').notNull().references(() => jobs.id),
  storageProvider: varchar('storage_provider', { length: 50, enum: ['local', 's3', 'gcs'] }),
  storagePath: text('storage_path').notNull(),
  contentType: varchar('content_type', { length: 100 }),
  sizeBytes: bigint('size_bytes', { mode: 'bigint' }),
  checksum: varchar('checksum', { length: 64 }),
  createdAt: time('created_at').defaultNow().notNull(),
  expiresAt: time('expires_at'),
}, t => [
  check('outputs_storage_provider', sql`${t.storageProvider} in ('local', 's3', 'gcs')`),
]);

/** Metered GPU time and cost attributed to a job and its tenant. */
export const usageRecords = pgTable('usage_records', {
  id: id(),
  orgId: orgId(),
  jobId: uuid('job_id').notNull(),
  gpuType: varchar('gpu_type', { length: 50 }),
  gpuSeconds: integer('gpu_seconds'),
  costUsd: decimal('cost_usd', { precision: 10, scale: 6 }),
  recordedAt: time('recorded_at').defaultNow().notNull(),
}, t => [
  foreignKey({
    name: 'usage_records_job_fk',
    columns: [t.orgId, t.jobId],
    foreignColumns: [jobs.orgId, jobs.id],
  }),
]);
