<img src="docs/assets/scope-logo.png" alt="SCOPE cat logo" width="112" height="112">

# SCOPE

SCOPE runs containerized GPU jobs in your own cloud account. Bring a container image, choose a GPU, and submit a job from the dashboard, CLI, or REST API. SCOPE tracks the run, makes its output downloadable, and records GPU time and cost.

**SCOPE is free to use.** You can sign in and run jobs without adding credits or a payment method. Local Docker runs have zero cloud cost. For cloud jobs, your provider bills your account directly. The dashboard and CLI show estimated compute costs at the provider rate.

[GPU marketplace](https://scope.imagica.co.in/gpus) · [Open the dashboard](https://scope.imagica.co.in/) · [Documentation](docs/README.md) · [CLI releases](https://github.com/Ordryth/scope/releases) · [Contributing](CONTRIBUTING.md)

## Start developing

The dashboard and backend share one pnpm workspace. The local stack runs GPU workloads on a CPU with Docker, PostgreSQL, and Redis. Follow the [first-run guide](docs/local-development.md) to install dependencies, migrate the database, and create a development key.

From the repository root, start the frontend, API, and worker together:

```sh
pnpm dev
```

Open the [local dashboard](http://127.0.0.1:5173) to browse GPUs. Use the seeded development key for the local CLI or API walkthrough. The hosted dashboard uses email sign-in. Check the [API readiness endpoint](http://127.0.0.1:3000/ready) for database and queue connectivity. If the API is already running, use `pnpm dev:dashboard` to start the frontend.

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

| Connection | GPU job executor | Browser GPU desktop | Live GPU job evidence |
| --- | --- | --- | --- |
| AWS | AWS Batch | Configured Batch pool | A10G job verified |
| Google Cloud | Google Cloud Batch | Configured GPU boot image | Account test pending |
| Azure | Azure Batch | Configured GPU pool | Account test pending |
| CoreWeave | Kubernetes Job | Desktop namespace and network policy | Account test pending |
| Lambda | Dedicated cloud instance | Configured GPU VM image | Account test pending |
| RunPod | Secure Cloud Pod | Batch jobs only | Account test pending |

The API integration suite exercises pairing, estimates, submission, usage and output links for all five paired runners using local fixtures. To verify capacity, CUDA access, output and teardown in a real account, follow the [provider runner guide](deploy/provider-runner/RUNNER.md). Interactive sessions also require the [desktop setup](deploy/desktop/README.md).

## Guides

- **Open a GPU desktop** — [Browser and CLI walkthrough, cloud connections and desktop images](deploy/desktop/README.md)

- **Develop a workload** — [CLI commands](apps/cli/README.md) and [local API, worker, and usage reference](docs/local-runtime.md)
- **Choose capacity** — [GPU marketplace and routing](deploy/marketplace/README.md) and [spot execution and checkpointing](deploy/marketplace/spot.md)
- **Operate SCOPE** — [AWS Batch infrastructure](deploy/terraform/README.md) and [self-hosted dashboard and API](deploy/hosted/README.md)

## License and community

You can use SCOPE commercially, self-host it, modify it, and distribute forks under the [Apache License 2.0](LICENSE). Keep the license and applicable [attribution notices](NOTICE) when redistributing. The [SCOPE Brand License](BRAND-LICENSE.md) explains how to identify compatible tools, forks, and independently operated services. Third-party components retain their own licenses.

Start with the [contributing guide](CONTRIBUTING.md) to propose a change or run the checks. The [code of conduct](CODE_OF_CONDUCT.md) covers participation. Send security concerns through the [private reporting channel](SECURITY.md).
