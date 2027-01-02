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

## Run a Runpod GPU session

Add `SCOPE_PASSWORD_AUTH=true` and `SCOPE_PUBLIC_ORIGIN=http://127.0.0.1:5173` to the root `.env`. Generate a key with `node -p "require('node:crypto').randomBytes(32).toString('hex')"` and set `SCOPE_RUNPOD_ENCRYPTION_KEY` to its output. Keep that key across API restarts so existing Pod credentials remain usable. An installation with hosted OpenID Connect can use its existing sign-in and add only the Runpod encryption key.

With PostgreSQL and Redis running, apply migrations and start the API. Run the dashboard in a second terminal.

```sh
pnpm db:migrate
pnpm --filter @scope/api dev
```

Set `NEXT_PUBLIC_AUTH_MODE=password` in `apps/frontend/.env.local` and run `pnpm dev:dashboard`. Open [Runpod sessions](http://127.0.0.1:5173/runpod), create an account, and connect a Runpod API key with Pod read and management permissions. Add your SSH public key to the same Runpod account for SSH access. Start an available Secure Cloud GPU, open JupyterLab with the password shown in SCOPE, and select **Stop GPU** when finished. Stopping terminates the Pod and deletes its local files. SCOPE estimates compute cost per second and Runpod bills the connected account directly.

Use an exact HTTPS dashboard origin in production and configure the dashboard’s `API_URL` for its same-origin API proxy.

## Run an AWS GPU notebook

Set `SCOPE_AWS_NOTEBOOK_PRINCIPAL_ARN` to the IAM role or IAM user behind the API's AWS credentials. An installation with `SCOPE_TRUSTED_PRINCIPAL` can use that principal. The API principal needs `sts:AssumeRole` for the customer roles under `/scope-customer/` and `pricing:GetProducts` for current On-Demand quotes. Configure the API's AWS credential chain, then apply `pnpm db:migrate` and restart the API.

To prefill CloudFormation, publish [the connection template](../apps/frontend/public/cloudformation/scope-connect.yaml) to S3 and set `SCOPE_AWS_NOTEBOOK_TEMPLATE_URL` to the HTTPS object URL CloudFormation can read. The local dashboard also offers template upload and displays the workspace values for the stack. Use the displayed stack name so SCOPE can derive the role ARN from the AWS account ID and region.

Open [Connect AWS](http://127.0.0.1:5173/connect/aws), select a region, and prepare the stack. Review the IAM resources in CloudFormation and create the stack. After `CREATE_COMPLETE`, enter the 12-digit account ID in SCOPE and verify the connection. The session dashboard lists AWS and Runpod offers together by hourly rate. AWS availability reflects the stack's Availability Zone and account quota. EC2 confirms capacity and remaining quota at launch.

On **Start GPU**, the AWS launch check shows the billed account, Availability Zone, EC2 read access, public pricing, quota limits and supported access methods. It also works when the connected catalog is empty. If an offer is blocked, choose an eligible alternative to review its account and estimate before starting. The check reads AWS metadata without creating an instance.

The stack uses an AWS Deep Learning AMI with NVIDIA drivers, an encrypted root volume, and outbound connectivity for bootstrap and Session Manager. On your computer, use the AWS CLI with credentials for the connected account and the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html). A user needs `ssm:StartSession` for the instance and the port forwarding document. Start the GPU, copy the Jupyter tunnel command from SCOPE, and open JupyterLab after bootstrap completes. Use **Stop GPU** to terminate the instance and delete the root volume. The estimate covers EC2 compute. AWS may also bill for storage, public IPv4, and data transfer.

## Compare GPUs from connected accounts

Open [the connected GPU marketplace](http://127.0.0.1:5173/marketplace) after signing in. Use **Connect providers** to add Runpod, AWS, or a paired provider runner. Sort and filter the offers by price, GPU model, VRAM per GPU, provider, and availability. Savings compare the lowest available quote with the next provider for the same GPU model, VRAM, and card count.

The marketplace refreshes account quotes every five minutes. **Refresh prices** requests a fresh quote and shows provider errors alongside any retained stale prices. **Start GPU** opens the access selector and rechecks the selected offer when you confirm. A paired provider with a configured base desktop opens a desktop session for up to one hour. Job-only connections send you to job setup. The [public GPU catalog](http://127.0.0.1:5173/gpus) is available without connecting an account.

## Connect to a remote GPU

Choose **Start GPU** from a marketplace offer or open [Start GPU](http://127.0.0.1:5173/start). Select an access method and confirm the hourly rate. The session page shows availability, connection commands, and a running compute estimate. **Stop GPU** terminates the machine and removes its local files.

- **Runpod.** New workstation sessions use Ubuntu 22.04 and CUDA 12.4 with a 50 GB container disk. The instance installs XFCE, noVNC, OpenSSH, and JupyterLab. Open the Desktop or JupyterLab link through Runpod’s HTTPS proxy and copy the corresponding credential from SCOPE. Register your public SSH key in Runpod. When the Pod has a direct SSH endpoint, copy the SSH configuration into `~/.ssh/config` and choose its host alias in VS Code Remote - SSH.
- **AWS.** Update an existing CloudFormation stack with the new template and verify the connection again to enable desktop access. Set `NotebookKeyName` to a regional EC2 key pair to enable SSH and VS Code. Use the AWS CLI and the Session Manager plugin on your computer. The copied tunnel commands forward Desktop on port 6080 or JupyterLab on port 8888. Retrieve the desktop password with the command shown under **Get the desktop password** in a Session Manager shell. SSH uses the `AWS-StartSSHSession` document. The connected AWS IAM user needs permission to start the applicable sessions. To prepare an optional AMI on a driver-equipped Ubuntu EC2 build host, run `bash scripts/build-ami.sh` from a checkout and create the AMI in EC2.
- **Paired providers.** Lambda, GCP, and Azure runners can advertise a dedicated SSH workstation through their `workstation` configuration. On first launch, paste your OpenSSH **public** key. The runner creates a VM separate from its Batch or desktop workloads. The default session limit is one hour. Keep the runner running so it can reconcile and remove resources at the deadline. Browser desktops remain available through paired pools with a compatible image and viewer. [Configure a paired SSH runner](../deploy/provider-runner/RUNNER.md)

### Use your local tools

On an SSH-ready marketplace offer, **Start GPU** opens the SSH session directly. Use **Configure access** for the browser options. Run `nvidia-smi` in your remote shell to confirm the GPU is visible. Add the copied SSH config to your local `~/.ssh/config` to use the same host alias in PowerShell, macOS or Linux terminals, VS Code Remote - SSH, and SCP.

- For ComfyUI, install it and its dependencies on the GPU and run `python main.py --listen 127.0.0.1 --port 8188` there. Run the copied app tunnel on your computer and open `http://127.0.0.1:8188`. You can change both port numbers to reach another remote service.
- For Blender, edit the scene in your local Blender, copy the `.blend` file to the GPU with SCP, render there with `blender -b`, and download the output. SCOPE provides the commands in the SSH panel. Save a Cycles GPU-enabled scene and make any linked assets available on the remote filesystem before rendering.

## Teams and spending limits

Sign in to the dashboard and open **Team**. Choose **Create workspace**, then connect AWS or Runpod from that workspace. Workspace members can use those connections to launch their own sessions. The connected cloud account is billed by its provider.

In **Team**, choose **Invite member**, enter an email address, and set a role and optional monthly limit in USD. Owners and admins can manage members and limits and view workspace usage. Members can launch GPU work and see their own usage. Viewers can browse prices and see their own usage. Use **Active workspace** to switch workspaces.

For local development, copy the invitation link into another browser profile and sign in or create an account with the invited address. A loopback link works on the machine running the dashboard. For email delivery on a shared deployment, set `RESEND_API_KEY` and `SCOPE_INVITE_FROM` to a Resend API key and a verified sender, and set `SCOPE_PUBLIC_ORIGIN` to the dashboard's reachable origin. Invitations expire after seven days and can be revoked from **Team**.

Limits are checked when work starts and when a direct session is extended. SCOPE reserves the maximum estimated compute cost before allocation. Usage follows UTC calendar months. **Team** shows warnings at 50%, 80%, and 100% of estimated spending. Workspace administrators can choose an alert or automatic session termination at 100%. The cloud provider may bill separately for storage and other services. Stop a member's active work before removing their access. Archiving a workspace disables access and preserves usage history.

### Direct session deadlines

RunPod and AWS sessions default to a 60-minute deadline measured from launch submission. Set a different duration in **Configure access** or **Start GPU**. A running session can be extended in the session page if there is enough remaining monthly budget. Each launch or extension can request up to 1,440 minutes. The timer warns during the last five minutes. Stopping terminates the machine and may delete its files.

When calling a direct session launch endpoint or `POST /v1/sessions/start` through the API, send an `Idempotency-Key` for each intended launch. Reuse the same key and body after a dropped connection to recover the session. The dashboard reuses its launch key on a retry. EC2 also uses the persisted session ID as its client token. For an uncertain RunPod allocation, SCOPE looks up the unique Pod name before attempting cleanup.

Keep at least one API instance running with background tasks enabled. The server checks deadlines and retries termination without a browser. A stopping or overdue session remains visibly unconfirmed until the provider reports termination or confirms the resource is absent. The Team page lets workspace administrators stop another member's session without revealing its access credentials. The **GPU sessions** page also shows inventory warnings. Check the provider console if SCOPE cannot confirm billing has ended.

For the AWS outage fallback, update the CloudFormation stack and reverify the connection while it has no active sessions. New instances launched with that stack also check their deadline from EC2 instance metadata and terminate on guest shutdown. This fallback depends on successful instance bootstrap and normal guest operation. The server remains responsible for RunPod termination and for AWS connections using older stacks. The migration gives existing direct session records an hour from upgrade to save work or extend their deadlines.

## Connect additional providers

Sign in as a workspace owner or admin and open **Connect providers**. SCOPE verifies the credentials before storing them and makes the resulting price catalog available to workspace members. Set `SCOPE_PROVIDER_ENCRYPTION_KEY` to a 64-character hex key for these connections. SCOPE uses `SCOPE_RUNPOD_ENCRYPTION_KEY` when the dedicated key is unset. Keep the chosen key stable across restarts.

- **Lambda Cloud.** Paste an API key that can list instances and instance types. The marketplace shows current instance prices and the regions with capacity reported by Lambda.
- **Google Cloud.** Enable Compute Engine, grant the service account Compute Viewer on the project, and upload its JSON key. Choose a region. SCOPE checks machine types and available regional GPU quota.
- **Microsoft Azure.** Grant the app registration's service principal Reader on the subscription. Supply the tenant, client, secret value, subscription, and location. SCOPE checks which VM sizes are listed for the subscription.
- **CoreWeave.** Supply the access token and Kubernetes API endpoint from the cluster's CoreWeave kubeconfig. The token needs permission to list pods in the selected namespace.
- **Vast.ai.** Supply an API key that can read the current account and search offers. The marketplace shows current on-demand rental offers.

Google Cloud, Azure, and CoreWeave use recently collected public prices where available and label reference estimates. Those connections confirm catalog access. GPU availability can vary at launch. The five new credential forms enable price comparison. Existing AWS, Runpod, and paired-runner launch paths remain available through the marketplace.
