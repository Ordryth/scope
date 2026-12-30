# Local API and worker reference

For installation and a first job, follow the [local development guide](local-development.md).

## API and development credentials

`GET /health` returns version `0.1.0`. `GET /ready` probes PostgreSQL and Redis. `GET /v1/pricing` is public. Supplying a key on that route requires `pricing:read`. Other versioned routes require `Authorization: Bearer <key>`. The API looks up generated keys by their indexed digest. Local development also supports salted PBKDF2 verifiers for seeded credentials. Both paths check expiration and scopes and record successful usage.

| Routes under /v1 | Scope | Behavior |
| --- | --- | --- |
| POST /deployments, PATCH or DELETE /deployments/:id | deployments:write | Create, edit, pause or soft-delete a deployment |
| GET /deployments, GET /deployments/:id | deployments:read | List or fetch tenant deployments |
| POST /jobs, POST /jobs/:id/cancel | jobs:write | Submit or cancel a pending or queued job |
| GET /jobs, GET /jobs/:id, GET /jobs/:id/output | jobs:read | List, inspect or redirect to a completed result |
| POST /jobs/estimate | jobs:read | Compare fastest, balanced and cheapest estimates |
| GET /usage, GET /usage/breakdown | usage:read | Aggregate metered jobs and GPU time by UTC date and GPU type |

Submit `{"deploymentId":"dep_<uuid>","input":{},"priority":10}` to `POST /v1/jobs`. A successful submission returns HTTP 202 with a job ID and a Location header. Lists accept a limit from 1 to 100 and one exclusive prefixed-ID cursor (`after` or `before`), ordered by UUID. Responses include `data`, `startCursor`, `endCursor` and a direction-specific `hasMore` in `pageInfo`. Jobs also accept a `status` filter.

For submissions that may be retried, send an `Idempotency-Key` header with a unique ID (1–128 letters, digits or `._:-`). Repeating the same parameters and key in the same organization returns the existing job ID, including after completion. Changing the parameters with that key returns HTTP 409. Choose a fresh key to start another job. The dashboard manages these IDs and the CLI exposes `scope run --request-id`.

## Queue and usage

Submissions commit a job and a queue synchronization record together. The API publishes to the BullMQ queue `scope:jobs:execute` using the public job ID for deduplication. Redis outages leave accepted jobs pending until reconciliation. Healthy submissions reach queued status. The local worker consumes queued jobs whenever its process is running. Cancellation commits the state change and schedules message removal.

Local Docker estimates show zero cloud cost and use the deployment timeout as an upper bound on runtime. Connected cloud estimates use the selected pool’s rates and GPU count. User and workspace spending limits apply to estimated provider costs.

The database lifecycle API rounds aggregate GPU milliseconds up to whole seconds and saves the terminal job and its usage in one transaction. SCOPE is free. New cloud cost records use the provider rate rounded to six decimal places in USD. Earlier records retain their original breakdowns. Repeated completion preserves the recorded usage. Usage dates are inclusive UTC calendar dates, defaulting to the current month through today.

## Local Docker worker

Start Docker Engine (Linux containers) and the Compose services, then run `pnpm db:migrate` and `pnpm db:seed`. In separate terminals run:

```sh
pnpm --filter @scope/api dev
pnpm --filter @scope/worker dev
```

Register a deployment with its image reference and submit a job through the API. The worker runs the image's configured entrypoint and pulls an image when missing from the daemon cache. Pre-pull private images with your registry credentials. Each container receives:

| Environment variable | Value |
| --- | --- |
| `SCOPE_JOB_INPUT` | Entire input serialized as JSON |
| `SCOPE_INPUT_<key>` | Each identifier-safe input key, preserving case; strings are literal, other values are JSON |
| `SCOPE_JOB_ID`, `SCOPE_JOB_ATTEMPT` | Public job ID and one-based attempt |
| Deployment environment | Values specified in `envVars`; SCOPE's runtime values take precedence |

Write files under `/output`. After a zero exit, the worker saves that directory, including nested and binary files, as a tar archive under `STORAGE_LOCAL_PATH` (default `outputs` at the repository root). Both processes must share this location. Fetch `GET /v1/jobs/:id/output` with a `jobs:read` key to download the archive. The result includes its byte size and SHA-256 checksum. Set `SCOPE_API_BASE_URL` to the API address clients can reach if it differs from localhost.

Jobs run one at a time per process, with an anonymous output volume, no network, dropped Linux capabilities, and limits of two CPUs, 1 GiB memory and 256 processes. Archives stream to disk and back to the client. The deployment timeout applies to each attempt. Use trusted images on a dedicated local development daemon.

A nonzero exit stores a bounded diagnostic from container logs. New jobs get one initial execution and three retries with 5, 10 and 20 seconds of backoff. Older queued messages retain their original retry policy. Jobs are queued between attempts and become permanently failed on exhaustion. Start and completion timestamps cover the entire lifecycle. For compatibility, local usage reports active attempt time multiplied by the deployment’s configured GPU count. The CPU worker records zero cost for these simulated GPU-seconds.

Heartbeats are published immediately and every 30 seconds under `scope:workers:<id>:heartbeat` in Redis, with a 90-second TTL. SIGINT and SIGTERM drain the active job. Logs include worker, job and attempt identifiers. Terminal webhooks use the public job ID as the `Idempotency-Key`. Delivery runs independently of usage recording and retries transient failures up to eight deliveries; exhausted entries remain in `webhook_outbox`. Public HTTP(S) endpoints are supported. For a local receiver, set `WORKER_LOCAL_WEBHOOK_ORIGIN` to its exact loopback origin.

Run `pnpm --filter @scope/worker test:docker` to exercise separate API and worker processes against disposable PostgreSQL, Redis and workload containers. It checks output download, retries, usage records, webhook delivery, heartbeats and shutdown during execution.

## Database

The schema includes GPU prices, a queue outbox, organizations, users, API keys, deployments, workers, jobs, outputs and usage records. Composite foreign keys keep deployments, workers, jobs and metered usage within the same organization. Job priority runs from 1 (highest) through 100. GPU milliseconds and output sizes use PostgreSQL bigint. Costs use decimal(16,6).

The incremental migration preserves previous job IDs and creation times, maps `succeeded` to `completed`, and assigns pre-tenant rows to a dedicated organization and paused deployment. Empty databases receive no placeholder rows.
