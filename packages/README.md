# Workspace packages

| Package | Responsibility | Entry point |
| --- | --- | --- |
| `@scope/shared` | Validate deployment and job payloads and define shared errors | [Schemas](shared/src/schemas) |
| `@scope/core` | Enforce job state transitions and calculate metered cost | [Job state](core/src/job-state.ts) and [cost engine](core/src/cost-engine.ts) |
| `@scope/db` | Define the PostgreSQL schema, migrations, and persisted job lifecycle | [Schema](db/src/schema.ts) and [migrations](db/src/migrations) |
| `@scope/queue` | Connect the API and local workers through Redis and BullMQ | [Job queue](queue/src/job-queue.ts) |
| `@scope/storage` | Read and write job artifacts on disk and in S3 | [Storage implementations](storage/src) |

The [applications](../apps/README.md) consume these packages through their workspace exports. Run `pnpm typecheck` at the repository root to check changes against callers.
