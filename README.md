<img src="docs/assets/scope-logo.png" alt="SCOPE cat logo" width="112" height="112">

# SCOPE

SCOPE is an open-source dashboard, CLI, and API for running GPU workloads in your own cloud account. Compare GPU prices, start an interactive GPU session, or submit a container job and download its results.

**SCOPE is free to use.** A local Docker smoke job runs on your CPU and incurs no cloud charges. For cloud workloads, the provider bills your connected account. SCOPE estimates compute cost. Storage, public IPs, and data transfer can add charges.

[GPU marketplace](https://scope.imagica.co.in/gpus) · [Hosted demo](https://scope.imagica.co.in/) · [Documentation](docs/README.md) · [CLI releases](https://github.com/Ordryth/scope/releases) · [Contributing](CONTRIBUTING.md)

## Quick start

Install Git, Node.js 20.19 or newer, pnpm 8.15.9, and Docker with Linux containers and Compose v2.20 or newer. Clone the repository and install its pinned dependencies.

~~~sh
git clone https://github.com/Ordryth/scope.git
cd scope
pnpm install --frozen-lockfile
~~~

In the new checkout, copy `.env.example` to `.env`. Use `cp .env.example .env` on macOS or Linux, or `Copy-Item .env.example .env` in PowerShell. Then run these commands from the repository root.

~~~sh
docker compose up -d --wait
pnpm db:migrate
pnpm db:seed
pnpm dev
~~~

Open the local dashboard to browse GPUs. The readiness endpoint checks database and queue connectivity. Generate a development API key to submit a local CPU job, or enable local password sign-in to try the workspace dashboard. [Local dashboard](http://127.0.0.1:5173) · [API readiness](http://127.0.0.1:3000/ready) · [Local job walkthrough](docs/local-development.md) · [Local sign-in](docs/local-development.md#run-a-runpod-gpu-session)

## Repository layout

| Directory | Contents |
| --- | --- |
| [apps/frontend](apps/frontend) | Next.js dashboard, UI features, and browser tests |
| [apps/api](apps/api) | Fastify backend, REST routes, cloud connections, and scheduling |
| [apps/worker](apps/worker) | Job execution, container outputs, and webhook delivery |
| [apps/cli](apps/cli) | The `scope` command-line client |
| [packages](packages/README.md) | Shared job logic, database schema, queue, storage, and API contracts |
| [deploy](deploy/README.md) | Local services, hosted control plane, and provider infrastructure |
| [examples/checkpointed-job](examples/checkpointed-job/README.md) | Runnable container workload and deployment manifest |
| [docs](docs/README.md) | Setup, workflows, and runtime reference |

## Run a job in your cloud

Run `pnpm mcp:setup` from this checkout to connect Claude Desktop and check browser access for Claude and ChatGPT. [SCOPE MCP setup](apps/mcp/README.md)

For a first run, select a verified connection with the CUDA example configured. Review the GPU model, card count, and estimated cost before starting the memory check. The completed job includes a result archive, recorded cost, and a CLI command to repeat it. [Run your first GPU job](https://scope.imagica.co.in/setup/first-job)

The public setup guides include the AWS stack, CUDA model source, and provider runner downloads. Developers can install the CLI directly from the website. [Cloud provider guides](https://scope.imagica.co.in/setup/cloud) · [Install the CLI](https://scope.imagica.co.in/setup/cli)

1. Sign in to the dashboard and open **Settings → Cloud connections**. For AWS, connect an IAM role for your Batch environment. For Google Cloud, Azure, CoreWeave, Lambda, or RunPod, pair a runner in your own environment and test the connection. [Provider runner setup](deploy/provider-runner/RUNNER.md)
2. Create a deployment with a container image your pool can pull. Select the GPU type and count available on that connection. The container reads JSON from `SCOPE_JOB_INPUT` and writes result files to `/output`. [Example workload](examples/checkpointed-job)
3. Select the deployment and connection, review the estimate, and submit your input. Open the job to follow its status, download the completed output, and inspect usage. Your cloud provider bills the connected account for the resources it supplies.

With the CLI installed and authenticated against the same workspace, use the deployment name and connection ID from your workspace.

```sh
scope connections
scope estimate my-model --connection CONNECTION_ID
scope run my-model --connection CONNECTION_ID --wait
```

## How connected jobs run

```mermaid
flowchart LR
  Client["Dashboard, CLI or MCP"] --> API["SCOPE API"]
  API --> DB[("PostgreSQL: jobs, reservations and usage")]
  API -->|Assume customer role| AWS["AWS Batch"]
  Runner["Paired runner in the customer's environment"] -->|Poll for work and report results| API
  Runner -->|Launch, observe and release| Cloud["Google Batch, Azure Batch, CoreWeave, Lambda or RunPod"]
  AWS --> Output["Customer object storage"]
  Cloud --> Output
```

The API checks workspace permissions, image approval and spending limits before accepting a job. Each paired runner keeps its cloud credentials and provider resource IDs locally. The runner reconciles the cloud resource and reports the result so SCOPE can record usage and return a signed download link.

| Provider | GPU jobs | Interactive GPU sessions | Live verification |
| --- | --- | --- | --- |
| AWS | AWS Batch with a customer IAM role | Direct EC2 session via Session Manager, or a configured Batch desktop pool | A10G Batch job verified. Direct EC2 sessions are experimental. |
| Google Cloud | Google Cloud Batch via a paired runner | Optional SSH workstation or configured desktop | Experimental. Account test pending. |
| Azure | Azure Batch via a paired runner | Optional SSH workstation or configured desktop | Experimental. Account test pending. |
| CoreWeave | Kubernetes Job via a paired runner | Configured desktop namespace and network policy | Experimental. Account test pending. |
| Lambda | Dedicated instance via a paired runner | Optional SSH workstation or configured desktop | Experimental. Account test pending. |
| RunPod | Secure Cloud Pod via a paired runner | Direct Secure Cloud session with JupyterLab, desktop, or SSH where available | Experimental. Account test pending. |
| Vast.ai | Price comparison | — | Experimental. Account test pending. |

The API integration suite exercises pairing, estimates, submission, usage and output links for all five paired runners using local fixtures. To verify capacity, CUDA access, output and teardown in a real account, follow the [provider runner guide](deploy/provider-runner/RUNNER.md). Paired browser desktops require additional configuration. [Desktop setup](deploy/desktop/README.md)

## Cost and security

- Set the maximum runtime before starting an AWS or RunPod session. Keep the SCOPE API running for automatic stop. Save your files before stopping and verify termination in your provider console if the status is unconfirmed.
- Expose shared installations over HTTPS and keep the database, Redis, credentials, and runner pairing files private. Use a dedicated cloud account or project for initial testing. [Self-hosting guide](docs/self-hosting.md)
- Review the current security limitations before opening a deployment to unfamiliar users or connecting an account that can incur costs. [Threat model](docs/threat-model.md) · [Private security reporting](SECURITY.md)

## Guides

- **Open a GPU desktop** — [Browser and CLI walkthrough, cloud connections and desktop images](deploy/desktop/README.md)

- **Develop a workload** — [CLI commands](apps/cli/README.md) and [local API, worker, and usage reference](docs/local-runtime.md)
- **Choose capacity** — [GPU marketplace and routing](deploy/marketplace/README.md) and [spot execution and checkpointing](deploy/marketplace/spot.md)
- **Operate SCOPE** — [AWS Batch infrastructure](deploy/terraform/README.md) and [self-hosted dashboard and API](deploy/hosted/README.md)
- **Verify a release** — [Live AWS and RunPod test](docs/live-test.md) and [changelog](CHANGELOG.md)

## License and community

You can use SCOPE commercially, self-host it, modify it, and distribute forks under the [Apache License 2.0](LICENSE). Keep the license and applicable [attribution notices](NOTICE) when redistributing. The [SCOPE Brand License](BRAND-LICENSE.md) explains how to identify compatible tools, forks, and independently operated services. Third-party components retain their own licenses.

Start with the [contributing guide](CONTRIBUTING.md) to propose a change or run the checks. The [code of conduct](CODE_OF_CONDUCT.md) covers participation. Send security concerns through the [private reporting channel](SECURITY.md).
