import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '@scope/db';
import { createDeployment, deploymentResponse, pageFields, pageResponse, patchDeployment, resourceId, singleCursor } from '@scope/shared';
import { authorize } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { deploymentService } from '../services/deployment.service.js';

export function registerDeployments(app: FastifyInstance, db: Database) {
  const service = deploymentService(db);
  const read = { onRequest: authorize(db, 'deployments:read') };
  const write = { onRequest: authorize(db, 'deployments:write') };
  const params = z.object({ id: resourceId('dep') });
  const query = z.object({ ...pageFields('dep'), match: z.string().min(1).max(255).optional() }).strict().refine(singleCursor, 'Choose one cursor');
  app.post('/deployments', write, async (r, reply) => {
    const result = await service.create(r.orgId, validate(createDeployment, r.body));
    return reply.code(201).send(deploymentResponse.parse(result));
  });
  app.get('/deployments', read, async r => pageResponse(deploymentResponse).parse(await service.list(r.orgId, validate(query, r.query))));
  app.get('/deployments/:id', read, async r => deploymentResponse.parse(await service.get(r.orgId, validate(params, r.params).id)));
  app.patch('/deployments/:id', write, async r => deploymentResponse.parse(
    await service.update(r.orgId, validate(params, r.params).id, validate(patchDeployment, r.body))));
  app.delete('/deployments/:id', write, async (r, reply) => {
    await service.update(r.orgId, validate(params, r.params).id, { status: 'deleted' });
    return reply.code(204).send();
  });
}
