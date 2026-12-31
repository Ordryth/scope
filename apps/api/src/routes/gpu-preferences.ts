import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { organizations, users, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';

const preferences = z.object({
  budget_limit_per_job:z.number().positive().max(1000000).optional(),
  budget_limit_daily:z.number().positive().max(1000000).optional(),
  default_strategy:z.enum(['cheapest','fastest','reliable']).optional(),
  allow_spot:z.boolean().optional(),
  preferred_regions:z.array(z.string().min(1).max(80)).max(30).optional(),
  min_gpu_vram:z.number().int().nonnegative().max(2048).optional(),
  auto_terminate_after_minutes:z.number().int().min(1).max(1440).optional(),
}).strict();
export function registerGpuPreferences(app: FastifyInstance, db: Database) {
  app.get('/gpu-preferences',{onRequest:authorize(db,'jobs:read')},async req => {
    const [org] = await db.select({settings:organizations.gpuPreferences}).from(organizations).where(eq(organizations.id,req.orgId));
    return preferences.parse(org?.settings ?? {});
  });
  app.post('/gpu-preferences',{onRequest:authorize(db,'gpu-preferences:write')},async req => {
    if (req.userId) {
      const [user] = await db.select({role:users.role}).from(users).where(eq(users.id,req.userId));
      if (!user || !['owner','admin'].includes(user.role)) throw new ApiError('FORBIDDEN','Workspace administrator access required');
    }
    const patch = validate(preferences,req.body);
    const [org] = await db.update(organizations).set({
      gpuPreferences:sql`coalesce(gpu_preferences,'{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`,
    }).where(eq(organizations.id,req.orgId)).returning({settings:organizations.gpuPreferences});
    return org?.settings;
  });
}
