import { z } from 'zod';
import { cloudProvider, gpuType, httpUrl, mode, money, resourceId, status, timestamp } from './common.schema.js';


export const jobOptions = z.object({
  command: z.array(z.string().max(2048)).min(1).max(64).optional(),
  gpuType: gpuType.exclude(['auto']).optional(),
  mode: mode.default('balanced'), allowSpot: z.boolean().default(true),
  spotOnly:z.boolean().default(false), onDemandFallback:z.boolean().default(true),
  maxInterruptions:z.number().int().min(1).max(100).default(3),
  checkpointInterval:z.number().int().min(5).max(3600).default(30),
  withinSeconds:z.number().int().min(1).max(604800).optional(),
  allowedProviders: z.array(cloudProvider).nonempty().optional(),
  allowedRegions: z.array(z.string().min(1).max(100)).nonempty().optional(),
  maxPricePerHour: z.number().finite().nonnegative().optional(),
  maxDailyCostUsd: z.number().finite().positive().optional(),
  maxCostUsd: z.number().finite().nonnegative().optional(),
  maxWaitSeconds: z.number().int().nonnegative().max(86400).optional(),
}).strict().superRefine((o,ctx)=>{
  if (!o.allowSpot && (o.spotOnly || o.mode==='spot')) ctx.addIssue({code:'custom',message:'Spot execution requires allowSpot'});
  if (o.withinSeconds !== undefined && o.mode!=='batch') ctx.addIssue({code:'custom',message:'withinSeconds requires batch mode'});
});
export const estimateRequest = z.object({ connectionId:z.string().uuid().optional(), deploymentId: resourceId('dep'), input: z.record(z.string(), z.unknown()), options: jobOptions.prefault({}) }).strict();
export const submitRequest = estimateRequest.extend({
  priority: z.number().int().min(1).max(100).default(10),
  webhookUrl: httpUrl.optional(),
});
export const costResponse = z.object({
  spotPricePerHour:z.number().nullable().optional(), onDemandPricePerHour:z.number().nullable().optional(),
  actualCost:z.number().optional(), onDemandWouldBe:z.number().nullable().optional(), saved:z.string().nullable().optional(),
  interruptions:z.number().optional(), resumedFrom:z.string().nullable().optional(),
  pricePerHour: z.number().optional(), savings: z.object({ vsAws: z.number().nullable(), vsBestAlternative: z.number().nullable() }).optional(),
  gpuSeconds: z.number().int().nonnegative(), gpuMinutes: z.number().nonnegative(),
  ratePerSecond: money, cloudCostUsd: money, scopeFeeUsd: money, totalCostUsd: money,
});
export const jobResponse = z.object({
  id: resourceId('job'), orgId: resourceId('org'), deploymentId: resourceId('dep'),
  attempt: z.number().int(), maxAttempts: z.number().int(),
  status, priority: z.number().int(), input: z.unknown(), output: z.unknown(), outputUrl: httpUrl.nullable(),
  error: z.string().nullable(), errorCode: z.string().nullable(),
  executionMode: mode, gpuTypeUsed: z.string().nullable(), providerUsed: z.string().nullable(),
  execution: z.object({ provider: cloudProvider, region: z.string(), gpu: z.string(), instanceType: z.string(), spot: z.boolean(), priceBasis: z.enum(['regional-spot-quote','zonal-spot-history']).optional(), quotedAt: timestamp }).nullable().optional(),
  connectionId:z.string().uuid().nullable().optional(), statusReason:z.string().nullable().optional(), providerState:z.string().nullable().optional(), providerUpdatedAt:timestamp.nullable().optional(),
  regionUsed: z.string().nullable(), cost: costResponse.nullable(),
  createdAt: timestamp, queuedAt: timestamp.nullable(), startedAt: timestamp.nullable(), completedAt: timestamp.nullable(),
});
