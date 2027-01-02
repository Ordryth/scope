# Applications

| To change… | Start here |
| --- | --- |
| A dashboard URL or page | [frontend/src/pages](frontend/src/pages) |
| A dashboard workflow, such as submitting a job | [frontend/src/features](frontend/src/features) |
| Public GPU catalog, connected marketplace, or interactive sessions | [Public marketplace](frontend/src/features/public-marketplace.tsx), [connected marketplace](frontend/src/features/connected-marketplace.tsx), and [GPU sessions](frontend/src/features/gpu-sessions.tsx) |
| Workspace preferences and API keys | [Workspace settings](frontend/src/features/workspace-settings.tsx) |
| Browser requests and API response types | [frontend/src/lib/api.ts](frontend/src/lib/api.ts) |
| A REST endpoint or its permissions | [api/src/routes](api/src/routes) and [api/src/middleware](api/src/middleware) |
| Job submission, estimates, or provider selection | [api/src/services](api/src/services) and [api/src/market](api/src/market) |
| How a local container runs and returns files | [worker/src/executors](worker/src/executors) |
| A terminal command | [cli/src](cli/src) |
| MCP tools and clients | [mcp/src](mcp/src) |

For a change that crosses the frontend and backend, follow the dashboard request to its matching API route. Shared payload validation lives in [packages/shared](../packages/shared), and persistent data lives in [packages/db](../packages/db).

Run `pnpm dev` from the repository root after completing [local setup](../docs/local-development.md). For a dashboard-only change with the API already running, use `pnpm dev:dashboard`. The frontend package name used by pnpm is `@scope/dashboard`. [Frontend development guide](frontend/README.md)
