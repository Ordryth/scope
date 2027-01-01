import { sessionUser } from '../routes/identity.js';
import { mcpPrincipal, mcpPermissions } from './mcp-principal.js';
import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { apiKeys, organizations, users, resolveLocalSeed, type Database } from '@scope/db';
import { ApiError } from '@scope/shared';

declare module 'fastify' {
  interface FastifyRequest {
    orgId: string;
    apiKeyName: string;
    apiKeyId: string;
    userId: string | null;
    jobOwnerId?: string;
  }
}

export const isWorkspaceAdmin = (role: string) => role === 'owner' || role === 'admin';
export function requireWorkspaceAdmin(role: string) {
  if (!isWorkspaceAdmin(role)) throw new ApiError('FORBIDDEN', 'Administrator access required.');
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export async function lockWorkspaceAdmin(tx: Transaction, orgId: string, userId: string) {
  const [workspace] = await tx.select().from(organizations)
    .where(and(eq(organizations.id, orgId), isNull(organizations.archivedAt))).for('update');
  const [member] = await tx.select().from(users)
    .where(and(eq(users.id, userId), eq(users.orgId, orgId), isNull(users.removedAt))).for('update');
  if (!workspace || !member) throw new ApiError('FORBIDDEN', 'Workspace membership is inactive.');
  requireWorkspaceAdmin(member.role);
  return { workspace, current: member };
}
export function requireGpuAccess(role: string) {
  if (role === 'viewer') throw new ApiError('FORBIDDEN', 'Viewers cannot start or stop GPU work.');
}
function checkRole(role: string, scope: string | null) {
  if (scope === '*' || scope === 'usage:read') requireWorkspaceAdmin(role);
  if (scope?.endsWith(':write')) requireGpuAccess(role);
}

function restrictJobs(request: FastifyRequest, user: Pick<typeof users.$inferSelect, 'id' | 'role' | 'accountId'>) {
  if (user.accountId && !isWorkspaceAdmin(user.role)) request.jobOwnerId = user.id;
}

/** Authenticate a scope before parsing a resource request. */
export function authorize(db: Database, scope: string | null, optional = false) {
  return async (request: FastifyRequest) => {
    const principal = mcpPrincipal.getStore();
    if (principal) {
      if (!scope || !mcpPermissions.has(scope)) throw new ApiError('FORBIDDEN', 'Outside MCP permissions');
      const [user] = await db.select({ id: users.id, role: users.role, accountId: users.accountId }).from(users)
        .innerJoin(organizations, eq(organizations.id, users.orgId))
        .where(and(eq(users.id, principal.id), eq(users.orgId, principal.orgId),
          isNull(users.removedAt), isNull(organizations.archivedAt)));
      if (!user) throw new ApiError('FORBIDDEN', 'Workspace membership is inactive.');
      checkRole(user.role, scope);
      restrictJobs(request, user);
      request.orgId = principal.orgId;
      request.userId = principal.id;
      request.apiKeyName = 'MCP OAuth';
      return;
    }
    const header = request.headers.authorization;
    if (!header) {
      const user = await sessionUser(db,request);
      if (user) {
        checkRole(user.role, scope);
        restrictJobs(request, user);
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
    const [org] = await db.select({ id: organizations.id }).from(organizations)
      .where(and(eq(organizations.id, key.orgId), isNull(organizations.archivedAt)));
    if (!org) throw new ApiError('FORBIDDEN', 'Workspace is inactive.');
    if (key.userId) {
      const [user] = await db.select().from(users).where(and(eq(users.id, key.userId), eq(users.orgId, key.orgId), isNull(users.removedAt)));
      if (!user) throw new ApiError('FORBIDDEN', 'Workspace membership is inactive.');
      checkRole(user.role, scope);
      restrictJobs(request, user);
    }
    request.apiKeyName = key.name ?? key.keyPrefix ?? 'Unnamed key';
    request.apiKeyId = key.id;
    request.userId = key.userId;
    request.orgId = key.orgId;
    await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, key.id));
  };
}
