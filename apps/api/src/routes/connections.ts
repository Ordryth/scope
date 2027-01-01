import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { gpuMemory, remotePool } from '../market/config.js';
import { createHash, randomBytes } from 'node:crypto';
import { runnerOnline, runnerProfile, runnerProviders } from '../services/runner-profile.js';
import { registerRunnerProtocol } from './runner.js';
import type { FastifyInstance } from 'fastify';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { cloudConnections, organizations, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { prepareFirstJob } from '../services/first-job.js';
import { approvedImage, immutableImage, connection, executorConfig, externalId, type Connection } from '../services/connections.js';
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
  app.get('/runner/source.tar.gz', { config: { rateLimit: { max: 12 } } }, async (_request, reply) => {
    const archive = new URL('../../dist/provider-runner.tar.gz', import.meta.url);
    return reply
      .header('Content-Disposition', 'attachment; filename="scope-provider-runner.tar.gz"')
      .type('application/gzip')
      .send(createReadStream(archive));
  });
  const principal = process.env.SCOPE_TRUSTED_PRINCIPAL;
  if (!principal && process.env.SCOPE_PAIRED_RUNNERS_ENABLED !== 'true') return;
  if (!principal && !z.string().url().startsWith('https://').safeParse(process.env.SCOPE_PUBLIC_ORIGIN).success)
    throw Error('Set SCOPE_PUBLIC_ORIGIN to the public HTTPS API origin when enabling paired runners.');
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
      supportedProviders: principal ? ['aws', ...runnerProviders.options] : runnerProviders.options,
      setup: {
        ...Object.fromEntries(runnerProviders.options.map(p=>[p,{instructions:'Start the SCOPE provider runner in your own environment. Creating this connection gives you a pairing file. Keep your provider credentials on the runner.'}])),

        ...(principal && { aws: {
          instructions:
            'Deploy the SCOPE runner in your AWS account. Trust ' +
            principal +
            ' with external ID ' +
            externalId(r.orgId) +
            '. Register the runner role ARN and region below.',
        } }),
      },
    };
  });
  app.get('/cloud-connections/:id/runner-config', {
    config: { rateLimit: { max: 30 } },
    preHandler: authorize(db, 'jobs:read'),
  }, async (r, reply) => {
    const c = await connection(db, r.orgId, validate(params, r.params).id);
    if (c.provider === 'aws') throw new ApiError('CONFLICT', 'AWS uses the customer Terraform stack and IAM role.');
    const file = new URL('../../../../deploy/marketplace/pools.example.json', import.meta.url);
    const { pools } = z.object({ pools: z.array(remotePool) }).parse(JSON.parse(await readFile(file, 'utf8')));
    const pool = pools.find(p => p.provider === c.provider);
    if (!pool) throw new Error('Missing provider setup example');
    if (pool.provider === 'gcp') pool.registries = [c.region + '-docker.pkg.dev', 'docker.io'];
    if (pool.provider === 'azure') pool.endpoint = 'https://YOUR_ACCOUNT.' + c.region + '.batch.azure.com';
    // Region is the paired compute location. S3 output can live in a different region.
    return reply.header('Content-Disposition', 'attachment; filename="runner.json"').send({
      pool: { ...pool, region: c.region }, vram: gpuMemory[pool.gpu], hourlyMicros: null,
      trustedImages: ['YOUR_REGISTRY/YOUR_MODEL@sha256:YOUR_64_HEX_DIGEST'],
    });
  });
  app.get('/cloud-connections/:id/image-approval', read, async (r) => {
    const { image } = validate(z.object({ image: z.string().max(2048).regex(immutableImage) }), r.query);
    const c = await connection(db, r.orgId, validate(params, r.params).id);
    if (fields(c).status !== 'verified') throw new ApiError('CONFLICT', 'Verify the connection before checking image approval.');
    const profile = c.provider === 'aws' ? await executorConfig(c) : runnerProfile.strip().parse(c.runnerProfile);
    return { approved: approvedImage(profile.trustedImages, image) };
  });
  app.post('/cloud-connections/:id/first-job', { onRequest: authorize(db, 'deployments:write') }, async (r) => {
    const c = await connection(db, r.orgId, validate(params, r.params).id);
    return prepareFirstJob(db, c);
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
    if (!principal) throw new ApiError('CONFLICT', 'AWS role connections are disabled on this installation.');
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
      if (!runnerOnline(c)) throw new ApiError('CONFLICT', 'No recent heartbeat. Start the runner with this connection’s pairing.json and runner.json.');
      if (c.status !== 'verified') throw new ApiError('CONFLICT', 'The runner is online but its provider check failed. Run the provider runner with --check to verify your pool and credentials.');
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
    await db.transaction(async tx => {
      await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, r.orgId)).for('update');
      const [current] = await tx.select({ id: cloudConnections.id }).from(cloudConnections)
        .where(and(eq(cloudConnections.orgId, r.orgId), eq(cloudConnections.id, c.id), isNull(cloudConnections.removedAt))).for('update');
      if (!current) throw new ApiError('NOT_FOUND', 'Connection disconnected');
      const [work] = await tx.execute(sql`select exists (
        select 1 from jobs where connection_id=${c.id} and status in ('pending','queued','running','interrupted')
        union all select 1 from desktop_sessions where connection_id=${c.id} and stopped_at is null
        union all select 1 from ssh_workstations where connection_id=${c.id} and stopped_at is null
      ) as active`);
      if (work?.active) throw new ApiError('CONFLICT', 'Stop active resources before disconnecting this provider.');
      await tx.update(cloudConnections).set({ removedAt: new Date() }).where(eq(cloudConnections.id, c.id));
    });
    return reply.code(204).send();
  });
}
