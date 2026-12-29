import { createReadStream } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { runnerOnline, runnerProviders } from '../services/runner-jobs.js';
import { registerRunnerProtocol } from './runner.js';
import type { FastifyInstance } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { cloudConnections, organizations, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { connection, executorConfig, externalId, type Connection } from '../services/connections.js';
const fields = (c: Connection) => ({
  id: c.id,
  name: c.name,
  provider: c.provider,
  region: c.region,
  account: c.account,
  status: c.provider !== 'aws' && c.status === 'verified' && !runnerOnline(c) ? 'pending' : c.status,
  testedAt: c.testedAt,
});
export function registerConnections(app: FastifyInstance, db: Database) {
  if (!process.env.SCOPE_TRUSTED_PRINCIPAL) return;
  app.get('/runner/source.tar.gz',async (_request,reply)=>reply
    .header('Content-Disposition','attachment; filename="scope-provider-runner.tar.gz"')
    .type('application/gzip').send(createReadStream(new URL('../provider-runner.tar.gz',import.meta.url))));
  registerRunnerProtocol(app,db);
  const admin = { onRequest: authorize(db, '*') },
    read = { onRequest: authorize(db, 'jobs:read') };
  const params = z.object({ id: z.string().uuid() });
  app.get('/cloud-connections', read, async (r) => {
    const rows = await db
      .select()
      .from(cloudConnections)
      .where(and(eq(cloudConnections.orgId, r.orgId), isNull(cloudConnections.removedAt)));
    const [org] = await db
      .select({ required: organizations.requiresConnection })
      .from(organizations)
      .where(eq(organizations.id, r.orgId));
    return {
      connections: rows.map(fields),
      canRouteJobs: true,
      canEstimateConnections: true,
      requiresConnection: org?.required,
      supportedProviders: ['aws',...runnerProviders.options],
      setup: {
        ...Object.fromEntries(runnerProviders.options.map(p=>[p,{instructions:'Start the SCOPE provider runner in your own environment. Creating this connection gives you a pairing file. Keep your provider credentials on the runner.'}])),

        aws: {
          instructions:
            'Deploy the SCOPE runner in your AWS account. Trust ' +
            process.env.SCOPE_TRUSTED_PRINCIPAL +
            ' with external ID ' +
            externalId(r.orgId) +
            '. Register the runner role ARN and region below.',
        },
      },
    };
  });
  app.post('/cloud-connections', admin, async (r, reply) => {
    const candidate = z.object({provider:runnerProviders}).safeParse(r.body);
    if (candidate.success) {
      const body=validate(z.object({name:z.string().trim().min(1).max(100),provider:runnerProviders,
        region:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,79}$/),configuration:z.object({}).strict()}).strict(),r.body);
      const token='scp_runner_'+randomBytes(32).toString('base64url');
      const [row]=await db.insert(cloudConnections).values({orgId:r.orgId,name:body.name,region:body.region,
        provider:body.provider,account:body.name,runnerDigest:createHash('sha256').update(token).digest('hex')}).returning();
      return reply.header('Cache-Control','no-store').code(201).send({...fields(row!),pairing:{
        origin:process.env.SCOPE_PUBLIC_ORIGIN,connectionId:row!.id,provider:body.provider,region:body.region,token}});
    }
    const body = validate(
      z.object({
        name: z.string().trim().min(1).max(100),
        provider: z.literal('aws'),
        region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
        configuration: z.object({
          roleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/scope-customer\/[\w+=,.@-]+$/),
        }),
      }),
      r.body,
    );
    const roleArn = body.configuration.roleArn;
    const [c] = await db
      .insert(cloudConnections)
      .values({
        name: body.name,
        orgId: r.orgId,
        roleArn,
        region: body.region,
        account: roleArn.split(':')[4]!,
      })
      .returning();
    return reply.code(201).send(fields(c!));
  });
  app.post('/cloud-connections/:id/test', admin, async (r) => {
    const c = await connection(db, r.orgId, validate(params, r.params).id);
    if (c.provider !== 'aws'){
      if(!runnerOnline(c) || c.status !== 'verified')throw new ApiError('CONFLICT','Start your paired runner and wait for its first provider check.');
      return fields(c);
    }
    let failure: unknown;
    try {
      await executorConfig(c);
    } catch (e) {
      failure = e;
    }
    const [row] = await db
      .update(cloudConnections)
      .set({ status: failure ? 'failed' : 'verified', testedAt: new Date() })
      .where(and(eq(cloudConnections.id, c.id), isNull(cloudConnections.removedAt)))
      .returning();
    if (!row) throw new ApiError('NOT_FOUND', 'Connection disconnected');
    if (failure) throw failure;
    return fields(row);
  });
  app.delete('/cloud-connections/:id', admin, async (r, reply) => {
    const c = await connection(db, r.orgId, validate(params, r.params).id);
    await db
      .update(cloudConnections)
      .set({ removedAt: new Date() })
      .where(eq(cloudConnections.id, c.id));
    return reply.code(204).send();
  });
}
