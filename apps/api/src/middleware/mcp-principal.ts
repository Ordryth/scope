import { AsyncLocalStorage } from 'node:async_hooks';

// Only the in-process REST request issued by an authenticated MCP tool enters this context.
export const mcpPrincipal = new AsyncLocalStorage<{ id: string; orgId: string }>();
export const mcpPermissions = new Set(['jobs:read', 'jobs:write', 'pricing:read', 'deployments:read', 'usage:read', 'gpu-preferences:write']);
