import type { FastifyInstance } from 'fastify';
import { randomBytes, createHash } from 'node:crypto';
import { and, eq, sql, desc } from 'drizzle-orm';
import { z } from 'zod';
import { apiKeys, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';

const range = z.object({start:z.string().date(), end:z.string().date()}).strict().refine(v=>v.start<=v.end, 'Start must precede end');
const readScopes = ['jobs:read','deployments:read','usage:read','pricing:read','desktop:read'];
export function registerDashboard(app:FastifyInstance, db:Database) {
  app.get('/usage/analytics',{onRequest:authorize(db,'usage:read')},async r=>{
    const {start,end}=validate(range,r.query);
    const from=new Date(start).toISOString(), until=new Date(Date.parse(end)+86400000).toISOString();
    const [daily,costs,providers,deployments]=await Promise.all([
      db.execute(sql`select to_char(created_at at time zone 'UTC','YYYY-MM-DD') as "day", count(*)::int jobs
        from jobs where org_id=${r.orgId} and created_at>=${from} and created_at<${until} group by 1 order by 1`),
      db.execute(sql`select to_char(recorded_at at time zone 'UTC','YYYY-MM-DD') as "day", sum(cost_usd)::float8 cost
        from usage_records where org_id=${r.orgId} and recorded_at>=${from} and recorded_at<${until} group by 1 order by 1`),
      db.execute(sql`select coalesce(provider,'unknown') name, sum(cost_usd)::float8 cost from usage_records
        where org_id=${r.orgId} and recorded_at>=${from} and recorded_at<${until} group by 1 order by 2 desc`),
      db.execute(sql`select d.name, d.id, count(distinct u.job_id)::int jobs, sum(u.gpu_seconds)::float8 seconds, sum(u.cost_usd)::float8 cost
        from usage_records u join jobs j on j.id=u.job_id and j.org_id=u.org_id join deployments d on d.id=j.deployment_id and d.org_id=j.org_id
        where u.org_id=${r.orgId} and u.recorded_at>=${from} and u.recorded_at<${until} group by d.id,d.name order by cost desc`)
    ]);
    return {daily,costs,providers,deployments};
  });
  const admin={onRequest:authorize(db,'*')};
  app.get('/keys',admin,async r=>({keys:await db.select({id:apiKeys.id,name:apiKeys.name,prefix:apiKeys.keyPrefix,
    expiresAt:apiKeys.expiresAt,lastUsedAt:apiKeys.lastUsedAt,scopes:apiKeys.scopes}).from(apiKeys)
    .where(eq(apiKeys.orgId,r.orgId)).orderBy(desc(apiKeys.createdAt)),current:r.apiKeyId}));
  app.post('/keys',admin,async (r,reply)=>{
    const {name,access}=validate(z.object({name:z.string().trim().min(1).max(100),access:z.enum(['read','operate'])}).strict(),r.body);
    const parent=r.apiKeyId ? (await db.select().from(apiKeys).where(and(eq(apiKeys.orgId,r.orgId),eq(apiKeys.id,r.apiKeyId))))[0] : undefined;
    if(r.apiKeyId && !parent) throw new ApiError('UNAUTHORIZED','Key was revoked');
    const key=(r.headers.authorization?.startsWith('Bearer sk_test_')?'sk_test_':'sk_live_')+randomBytes(32).toString('base64url');
    await db.insert(apiKeys).values({name,orgId:r.orgId,userId:r.userId,keyHash:createHash('sha256').update(key).digest('hex'),keyPrefix:key.slice(0,10),
      scopes:access==='read'?readScopes:[...readScopes,'jobs:write','deployments:write','desktop:write'],expiresAt:parent?.expiresAt});
    return reply.code(201).header('Cache-Control','no-store').send({key});
  });
  app.delete('/keys/:id',admin,async(r,reply)=>{
    const {id}=validate(z.object({id:z.string().uuid()}),r.params);
    if(id===r.apiKeyId) throw new ApiError('CONFLICT','Use another administrator key to revoke this session.');
    const removed=await db.delete(apiKeys).where(and(eq(apiKeys.orgId,r.orgId),eq(apiKeys.id,id))).returning({id:apiKeys.id});
    if(!removed.length) throw new ApiError('NOT_FOUND','Key not found');
    return reply.code(204).send();
  });
}
