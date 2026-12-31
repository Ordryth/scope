import { sessionUser } from '../routes/identity.js';
import { mcpPrincipal, mcpPermissions } from './mcp-principal.js';
import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { apiKeys, resolveLocalSeed, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';

declare module 'fastify' {
  interface FastifyRequest { orgId: string; apiKeyName: string; apiKeyId: string; userId: string | null }
}

/** Authenticate a scope before parsing a resource request. */
export function authorize(db: Database, scope: string | null, optional = false) {
  return async (request: FastifyRequest) => {
    const principal = mcpPrincipal.getStore();
    if (principal) {
      if (!scope || !mcpPermissions.has(scope)) throw new ApiError('FORBIDDEN', 'Outside MCP permissions');
      request.orgId = principal.orgId;
      request.userId = principal.id;
      request.apiKeyName = 'MCP OAuth';
      return;
    }
    const header = request.headers.authorization;
    if (!header) {
      const user = await sessionUser(db,request);
      if (user) {
        if (scope === '*' && user.role !== 'owner' && user.role !== 'admin') throw new ApiError('FORBIDDEN','Administrator access required');
        request.orgId=user.orgId;request.userId=user.id;request.apiKeyName='Browser session';
        return;
      }
      if (optional) return;
    }
    const match = /^Bearer (sk_(?:live|test)_[A-Za-z0-9_-]{20,128})$/i.exec(header ?? '');
    if (!match?.[1]) throw new ApiError('UNAUTHORIZED', 'A valid API key is required');
    const digest = createHash('sha256').update(match[1]).digest('hex');
    const local = match[1].startsWith('sk_test_') && !process.env.SCOPE_OIDC_ISSUER && process.env.NODE_ENV !== 'production';
    const seeded = local ? await resolveLocalSeed(db, match[1], digest) : undefined;
    const keys = seeded ?? await db.select().from(apiKeys).where(and(eq(apiKeys.keyHash, digest),
      or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`)))).limit(2);
    const [key, duplicate] = keys;
    if (!key || duplicate || (key.expiresAt && key.expiresAt <= new Date())) throw new ApiError('UNAUTHORIZED', 'Invalid or expired API key');
    if (scope !== null && !key.scopes?.some(s => s === '*' || s === scope)) throw new ApiError('FORBIDDEN', 'Insufficient API key scope');
    request.apiKeyName = key.name ?? key.keyPrefix ?? 'Unnamed key';
    request.apiKeyId = key.id;
    request.userId = key.userId;
    request.orgId = key.orgId;
    await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
  };
}
