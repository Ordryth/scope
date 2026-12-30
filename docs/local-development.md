# Run SCOPE locally

This walkthrough starts the frontend, API, and worker and runs the included example on a CPU, from API submission to a downloadable result. You need Git, Node.js 20.19 or newer, pnpm 8.15.9, and Docker Engine or Docker Desktop running Linux containers with Compose v2.20 or newer.

## Start the services

Run the following in a new checkout. If you already have a local `.env`, keep it and check its values against [.env.example](../.env.example).

```sh
git clone https://github.com/Ordryth/scope.git
cd scope
pnpm install --frozen-lockfile
```

Copy the development configuration and generate a key for this terminal. The seeder stores a salted PBKDF2 verifier for this local credential. If you already have a development key, reuse it when seeding. Your next authenticated local request upgrades its record and keeps the same workspace and permissions.

If another administrator revokes a candidate key between seeding and first sign-in, the API rejects an unrecognized credential. Run `pnpm db:seed` again with the key you want to provision.

**macOS or Linux**

```sh
[ -f .env ] || cp .env.example .env
export SCOPE_SEED_API_KEY="$(node -p "'sk_test_' + require('node:crypto').randomBytes(24).toString('hex')")"
```

**PowerShell**

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
$env:SCOPE_SEED_API_KEY = node -p "'sk_test_' + require('node:crypto').randomBytes(24).toString('hex')"
```

Run these commands from the repository root in that same terminal. Seeding creates GPU pricing records and a local workspace for the generated key.

```sh
docker compose up -d --wait
pnpm db:migrate
pnpm db:seed
docker build -t scope-checkpointed-sum:dev examples/checkpointed-job
```

Open a second terminal in the repository root and run `pnpm dev`. Leave it running for the rest of the walkthrough. Open [the dashboard](http://127.0.0.1:5173) to browse GPUs. **Continue with email** opens the hosted workspace. Use your seeded development key for the local API walkthrough below. Visit [the readiness endpoint](http://localhost:3000/ready) to check that the API can reach PostgreSQL and Redis.

## Submit a first job

In the original terminal, run `node` to open the interactive Node.js shell. Paste the lines below in order. The same commands work on Windows, macOS, and Linux.

```js
const base = 'http://localhost:3000/v1'
const headers = { authorization: 'Bearer ' + process.env.SCOPE_SEED_API_KEY }
async function post(path, body) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw Error(await response.text())
  return response.json()
}
const deployment = await post('/deployments', { name: 'Local sum', containerImage: 'scope-checkpointed-sum:dev' })
const job = await post('/jobs', { deploymentId: deployment.id, input: { steps: 3 } })
job.id
```

Inspect the job. Repeat this line until the status is `completed`. If it reports `failed`, inspect the error and the worker terminal.

```js
await (await fetch(base + '/jobs/' + job.id, { headers })).json()
```

Download the output archive in the Node shell.

```js
const result = await fetch(base + '/jobs/' + job.id + '/output', { headers })
if (!result.ok) throw Error(await result.text())
await require('node:fs/promises').writeFile('scope-result.tar', Buffer.from(await result.arrayBuffer()))
```

Enter `.exit` to leave Node. Run `tar -tf scope-result.tar` to see the archived output. The example's `result.json` contains three steps and a sum of six. The local Docker job records zero compute cost.

## Development commands

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Start the API, worker, and dashboard in watch mode |
| `pnpm dev:dashboard` | Start only the dashboard on port 5173 using an existing API |
| `pnpm lint`, `pnpm typecheck` | Run ESLint and TypeScript checks |
| `pnpm build`, `pnpm test` | Build workspaces and run the test suites |
| `pnpm --filter @scope/worker test:docker` | Exercise submission, retries, output, usage recording, and shutdown in disposable containers |
| `pnpm db:generate`, `pnpm db:migrate` | Generate a migration after a schema edit and apply pending migrations |

Stop the API and worker with Ctrl+C, then run `docker compose down`. Compose keeps the database and Redis volumes between runs. To inspect the development database, open [Adminer](http://localhost:8080), select PostgreSQL, and use server `postgres` and the database credentials from `.env.example`.

PostgreSQL, Redis, Adminer, and the API bind to `127.0.0.1` by default. If a port is occupied, set `POSTGRES_PORT`, `REDIS_PORT`, or `ADMINER_PORT` in `.env` and update `DATABASE_URL` or `REDIS_URL` to match. For a shared development host, set `COMPOSE_BIND_IP` to the intended interface and restrict access to trusted clients. Set the API interface separately with `API_HOST`.

For route scopes, pagination, usage, and worker behavior, see the [local runtime reference](local-runtime.md).
