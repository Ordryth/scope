import { and, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { providerConnections, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';
import { z } from 'zod';
import { HttpError } from '../market/providers/contract.js';
import { lockWorkspaceAdmin, requireWorkspaceAdmin } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { directProvider, providerCatalog, providerCredentialContext, providerEncryptionKey, providerInput, providerPricingEnabled } from '../services/provider-catalog.js';
import { encryptCredential } from '../services/credential-encryption.js';
import { sessionUser } from './identity.js';

const selected = {
  provider: providerConnections.provider, name: providerConnections.name, account: providerConnections.account,
  region: providerConnections.region, verifiedAt: providerConnections.verifiedAt,
};
const names = { lambda: 'Lambda Cloud', gcp: 'Google Cloud', azure: 'Microsoft Azure', coreweave: 'CoreWeave', vast: 'Vast.ai' };

export function registerProviderConnections(app: FastifyInstance, db: Database) {
  const params = z.object({ provider: directProvider });
  async function admin(request: FastifyRequest) {
    const user = await sessionUser(db, request);
    if (!user) throw new ApiError('UNAUTHORIZED', 'Sign in to manage provider connections.');
    requireWorkspaceAdmin(user.role);
    return user;
  }

  app.get('/provider-connections', async request => {
    const actor = await admin(request);
    return { pricingEnabled: providerPricingEnabled(),
      connections: await db.select(selected).from(providerConnections).where(eq(providerConnections.orgId, actor.orgId)) };
  });
  app.post('/provider-connections/:provider', { config: { rateLimit: { max: 10 } } }, async (request, reply) => {
    const actor = await admin(request);
    const { provider } = validate(params, request.params);
    const body = validate(z.record(z.string(), z.unknown()), request.body);
    const input = validate(providerInput, { ...body, provider });
    const key = providerEncryptionKey();
    let catalog;
    try {
      catalog = await providerCatalog(db, input, true);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof HttpError && [400, 401, 403, 404].includes(error.status))
        throw new ApiError('BAD_REQUEST', 'The provider rejected this connection. Check the credentials, identifiers, and read permissions.');
      throw new ApiError('SERVICE_UNAVAILABLE', 'Could not verify this provider. Try again when its API is available.');
    }
    const encryptedCredentials = encryptCredential(JSON.stringify(input), providerCredentialContext(actor.orgId, provider), key);
    const values = { name: input.name ?? names[provider], account: catalog.account, region: catalog.region,
      encryptedCredentials, verifiedAt: new Date() };
    const connection = await db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      const [row] = await tx.insert(providerConnections).values({ orgId: actor.orgId, provider, ...values })
        .onConflictDoUpdate({ target: [providerConnections.orgId, providerConnections.provider], set: values })
        .returning(selected);
      return row;
    });
    return reply.header('Cache-Control', 'no-store').send({ connection, offerCount: catalog.quotes.length });
  });
  app.delete('/provider-connections/:provider', async (request, reply) => {
    const actor = await admin(request);
    const { provider } = validate(params, request.params);
    await db.transaction(async tx => {
      await lockWorkspaceAdmin(tx, actor.orgId, actor.id);
      await tx.delete(providerConnections).where(and(eq(providerConnections.orgId, actor.orgId), eq(providerConnections.provider, provider)));
    });
    return reply.code(204).send();
  });
}
