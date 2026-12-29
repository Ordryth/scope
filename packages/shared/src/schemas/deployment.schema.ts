import { z } from 'zod';
import { gpuType, resourceId, timestamp } from './common.schema.js';

const fields = {
  name: z.string().trim().min(1).max(255).regex(/[A-Za-z0-9]/),
  containerImage: z.string().trim().min(1).max(2048),
  gpuType, gpuCount: z.number().int().min(1).max(256),
  minVramGb: z.number().int().positive().max(2048).nullable(),
  timeoutSeconds: z.number().int().min(1).max(86400),
  minWorkers: z.number().int().min(0).max(10000), maxWorkers: z.number().int().min(0).max(10000),
  envVars: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()),
};
export const createDeployment = z.object({
  ...fields, gpuType: gpuType.default('auto'), gpuCount: fields.gpuCount.default(1),
  minVramGb: fields.minVramGb.optional(), timeoutSeconds: fields.timeoutSeconds.default(300),
  minWorkers: fields.minWorkers.default(0), maxWorkers: fields.maxWorkers.default(10),
  envVars: fields.envVars.optional(),
}).strict().refine(v => v.minWorkers <= v.maxWorkers, 'minWorkers exceeds maxWorkers');

export const patchDeployment = z.object({ ...fields, status: z.enum(['active','paused']) })
  .partial().strict().refine(v => Object.keys(v).length > 0, 'Empty patch');

export const deploymentResponse = z.object({
  ...fields, id: resourceId('dep'), orgId: resourceId('org'), slug: z.string(),
  envVars: fields.envVars.nullable(), status: z.enum(['active','paused','deleted']),
  createdAt: timestamp, updatedAt: timestamp,
});
