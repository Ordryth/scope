# SCOPE CLI

Use Node.js 20 or newer. To install on a laptop, open the [SCOPE CLI setup guide](https://scope.imagica.co.in/setup/cli). It serves an installable package and provides commands for Windows, macOS, and Linux. You can browse GPU prices before signing in.

Versioned packages are also available from [GitHub Releases](https://github.com/Ordryth/scope/releases). Download the CLI tarball and run `npm install --global ./scope-cli-<version>.tgz` in the download directory. Starting with 0.3.2, the package includes a project attribution notice alongside the Apache license.

To develop the CLI from a SCOPE checkout, install the workspace, build the CLI, and link the `scope` executable:

```sh
pnpm install --frozen-lockfile
pnpm --filter @scope/cli build
cd apps/cli
npm link
```

Start your SCOPE API separately. The default API address is `http://127.0.0.1:3000`. To use a hosted API, run `scope config set apiUrl https://scope.example.com`.

## Deploy and run

The CLI registers the pushed registry digest and checks whether each verified workspace runner approves that exact image. To check one runner, use `scope deploy --repository REPOSITORY --connection ID`. Approve the printed digest in your runner configuration before estimating or running it. The [first-job walkthrough](https://scope.imagica.co.in/setup/first-job) selects the account by name and supplies the repeat command.

In a project with a Dockerfile:

```sh
scope init
scope validate
scope login
scope deploy
scope run my-model --input '{"prompt":"hello"}' --wait
scope logs job_<id> --follow
```

Use the deployment name printed by `scope deploy`. On Windows PowerShell 5.1, `scope run my-model --file input.json --wait` avoids native command-line JSON quoting issues. Input files must contain a JSON object, e.g. `{"prompt":"hello"}`.

### Run from your project folder

After signing in and deploying your image, run `scope connections`. Copy your verified connection’s ID into the top-level `connection` field of `scope.yaml`. The project’s `name` identifies the deployment. From that folder you can now estimate and run without copying IDs each time:

```sh
scope estimate
scope run --wait
```

For a job with input, add `--file input.json` to both commands. Use `--connection` to override the project setting for a single command. Passing a deployment name explicitly works from any directory and ignores project defaults.

`scope init` uses the current folder name and writes:

```yaml
name: my-model
gpu: auto
container:
  dockerfile: ./Dockerfile
timeout: 300
scaling:
  min: 0
  max: 10
```

Timeout is in seconds. The scaling settings are deployment metadata; the Batch compute environment controls actual cluster capacity. Use the dashboard GPU selector or GET /v1/hardware for the current deployment model list. The CLI also accepts `a100` as an alias for the 40 GB variant. Each runner needs a matching machine, GPU drivers and quota. The dev environment provides A10G.

Deploy uses Docker Buildx to build a Linux/amd64 image with the project directory as build context. It uses your local AWS CLI credentials to log Docker in to ECR and push a unique image tag. The authenticated API advertises the model repository. For an operator-provided alternative, run `scope config set ecrRepository <private-ECR-repository-URL>`. The job role needs pull access there. Developers need ECR authorization-token and push permissions. The deployment is registered or updated only after the push succeeds.

For Google Cloud, Azure, CoreWeave or Lambda, use `--repository` with an image path your runner can pull. The CLI uses your existing Docker login for Artifact Registry, ACR, Docker Hub and GHCR. For example, `scope deploy --repository docker.io/YOUR_NAMESPACE/my-model --gpu-count 2` registers a two-GPU deployment. Replace the namespace with your lowercase Docker Hub name and approve the printed digest on the runner.

## Commands

| Command | Behavior |
| --- | --- |
| `scope login`, `logout`, `whoami` | Validate a key, clear the saved key, or show organization and identity. Organization-owned keys show their key name. |
| `scope init`, `validate` | Create a new manifest or check its YAML and schema. |
| `scope deploy [--gpu a100]` | Create or update a deployment using the manifest name. |
| `scope deployments list`, `scope deployments delete <name>` | List across all pages or soft-delete the named deployment. |
| `scope run <deployment> [--input <json> / --file <path>] [--cheapest / --spot] [--wait]` | Submit once and print the job ID. Waiting prints the terminal result, cost and output location. Ctrl+C stops waiting; cancellation is explicit. |
| `scope jobs list [--status running]` | Show the 20 most recently submitted matching jobs. |
| `scope jobs get <id>`, `scope jobs cancel <id>` | Inspect job details or request cancellation. |
| `scope logs <id> [--follow]` | Read CloudWatch events across attempts or follow until completion. Workload stdout buffering can delay individual lines. |
| `scope estimate <deployment> [--input <json> / --file <path>]` | Preview runtime and cost. |
| `scope usage [--month 2024-01]`, `scope pricing` | View usage for a UTC calendar month or current GPU rates. |
| `scope config set <key> <value>`, `scope config get <key>`, `scope config list` | Manage `apiUrl` and `ecrRepository`. |

Spot requests require platform support. The current AWS dev provider returns an error when requested; retry without `--spot` to use On-Demand explicitly.

## Credentials and automation

For an interactive Linux workspace, run `scope desktop offers` and choose a connection. For example, `scope desktop start --connection CONNECTION_ID --gpu A10G --template base --hours 1` opens the browser when the display is ready. Use `scope desktop status` to find the session again and `scope desktop stop SESSION_ID` to release it. [Desktop setup and file export](../../deploy/desktop/README.md)

Login masks interactive input, validates the key and saves it in `~/.scope/config.json`. The file is created with owner-only permissions on POSIX. Windows uses the profile directory's ACLs. A saved key is scoped to its API origin. Config output omits credentials. For CI, use `SCOPE_API_URL` and `SCOPE_API_KEY`, or provide the key on standard input to `scope login`. Logout clears saved credentials; environment variables belong to the calling shell.

The local CLI uses the updated API and database migration. For other installations, migrate, publish the streaming launcher, apply the Terraform changes and export the refreshed executor settings before restarting the API. See the [deployment guide](../../deploy/terraform/README.md).

### Retrying a run

The CLI prints a request ID before submitting. If the connection drops, repeat your original command with the same `--request-id` to retrieve the job. In automation, choose a unique ID for each intended run and persist it before calling the CLI. Reusing it with different input returns HTTP 409.

Set `gpuCount: 2` in `scope.yaml` or run `scope deploy --gpu-count 2` to request two GPUs on one machine. The command-line option overrides the file. An existing deployment keeps its configured count when both are omitted. New deployments default to one GPU. Paired non-AWS runners require the configured whole-node GPU count.
