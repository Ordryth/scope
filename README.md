# SCOPE

SCOPE (Serverless Compute Orchestration Platform Engine) is an open-source foundation for serverless GPU orchestration. Phase 0 provides the database schema, infrastructure clients, API probes and worker extension points. Workload submission, authentication, GPU provisioning and billing are reserved for later phases.

## Local development

Use Node.js 20+, pnpm 8.15.9 and Docker Compose v2.20+ with Docker Desktop or Docker Engine running. From the repository root:

```sh
pnpm install --frozen-lockfile
[ -f .env ] || cp .env.example .env
set -a
. ./.env
set +a
docker-compose up -d --wait
pnpm db:migrate
pnpm dev
```

In PowerShell, replace the environment setup commands with:

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
Get-Content .env | ForEach-Object {
  if ($_ -match '^([A-Z_][A-Z0-9_]*)=(.*)$') {
    [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process')
  }
}
```

Adminer is available at `http://localhost:8080`. Select PostgreSQL and use server `postgres`, database and user `scope`, and password `scope_dev_password`. Compose stores data in the `postgres_data` and `redis_data` volumes. The previous scaffold used `pgdata` and `redisdata`; export any existing data before switching volumes, then restore it before applying migrations.

If host ports are occupied, set `POSTGRES_PORT`, `REDIS_PORT` and `ADMINER_PORT` before starting Compose and adjust `DATABASE_URL` and `REDIS_URL` to match. Use `COMPOSE_BIND_IP=127.0.0.1` for loopback-only access. Stop the stack with `docker-compose down`.

## API and worker

`GET /health` reports process liveness. `GET /ready` checks PostgreSQL and Redis and returns HTTP 503 when a dependency is unavailable. API requests and responses use Zod schemas. The example environment listens on `0.0.0.0:3000`. The worker connects to Redis and accepts a BullMQ processor when an execution backend is implemented.

## Database

The schema defines organizations, users, API keys, deployments, workers, jobs, outputs and usage records. Composite foreign keys keep deployments, workers, jobs and metered usage within the same organization. Job priority runs from 1 (highest) through 100. GPU milliseconds and output sizes use PostgreSQL bigint. Costs use decimal(10,6).

The incremental migration preserves previous job IDs and creation times, maps `succeeded` to `completed`, and assigns pre-tenant rows to a dedicated organization and paused deployment. Empty databases receive no placeholder rows.

## Workspaces

| Workspace | Responsibility |
| --- | --- |
| apps/api | Fastify probes and validated HTTP responses |
| apps/worker | BullMQ connection and processor contract |
| packages/db | Drizzle schema, migrations and PostgreSQL client |
| packages/core | Job lifecycle types |
| packages/queue | Redis connection options and BullMQ producer |
| packages/storage | Local filesystem and S3 object storage adapters |
| packages/shared | Zod payload contracts, error types and environment helpers |

## Repository commands

| Command | Purpose |
| --- | --- |
| `pnpm build` | Compile all workspaces in dependency order |
| `pnpm dev` | Start the API and worker in watch mode |
| `pnpm typecheck` | Check all workspaces with strict TypeScript |
| `pnpm lint` | Check code with ESLint |
| `pnpm test` | Build and run tests, including schema checks when DATABASE_URL points to a migrated database |
| `pnpm db:generate` | Generate a migration after a schema edit |
| `pnpm db:migrate` | Apply pending migrations to DATABASE_URL |

After building, run either app with `pnpm --filter @scope/api start` or `pnpm --filter @scope/worker start`. CI installs from the frozen lockfile, checks for schema drift, builds the workspaces and tests against PostgreSQL 15 and Redis 7.

SCOPE is distributed under the [Apache License 2.0](LICENSE).
