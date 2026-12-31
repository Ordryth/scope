# SCOPE MCP server

Compare GPUs and run an approved container across the cloud accounts connected to your SCOPE workspace. AWS uses Batch. Google Cloud, Azure, CoreWeave, Lambda and RunPod use paired runners. Your cloud account supplies and bills the hardware. Claude Desktop and Codex CLI can launch the MCP server locally. The hosted transport uses the same tools.

After connecting, try this prompt:

> Show A100 prices from my providers. Preview a run of my deployment on the cheapest eligible connection and tell me the estimated cost before starting.

## Set up

With Node.js 20.19+ and pnpm installed, run this command from a SCOPE checkout:

```sh
pnpm mcp:setup
```

Setup builds the server, checks browser availability and configures the active Claude Desktop profile. If prompted, enter your workspace key in the terminal. Fully quit and reopen Claude Desktop and ask “List my SCOPE cloud connections.” For browser-only setup, use `pnpm mcp:setup --browser-only`. Add `--no-open` to keep setup in the terminal. If multiple desktop profiles exist, open the one you use or set `SCOPE_CLAUDE_CONFIG` to its absolute configuration file path.

On an installation serving the updated dashboard, **/setup/mcp** provides a copyable one-command npm installer for another laptop. It uses a versioned archive from that installation. When npm runs from its temporary exec cache, setup installs a persistent desktop runtime under `~/.scope/mcp-runtime`. The local server reads its origin-bound credential from `~/.scope/config.json`. Use `--origin https://your-scope.example` for your own installation.

For Codex CLI, use the absolute path to the built server:

```sh
codex mcp add scope --env SCOPE_API_URL=https://scope.imagica.co.in -- node "/absolute/path/to/scope/apps/mcp/dist/index.js"
```

## Claude and ChatGPT in the browser

Open your SCOPE workspace once, then open **/setup/mcp**. Browser users can skip the terminal. Copy the HTTPS server URL and the public client ID for your assistant. Add a custom connector in Claude settings, or choose **Plugins → + → Add custom MCP server** in an eligible ChatGPT web workspace. Select OAuth with a predefined client and leave the secret empty. Sign in to SCOPE and approve the connection. OpenAI lists custom MCP connections on the web for Business and Enterprise/Edu with the appropriate workspace permissions. [Claude connectors](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp) · [ChatGPT access](https://help.openai.com/en/articles/12584461)

### Enable browser access on a hosted installation

1. Build the updated API and dashboard images and configure their immutable digests in the hosted release variables. Set `browser_mcp = true` in the same release.
2. Review the hosted Terraform plan and apply it. Terraform creates separate public Cognito clients, the tool scope, and HTTPS routing to the MCP service. The legacy confidential ChatGPT client remains available for installations using `chatgpt_callback_url`.
3. Check `/.well-known/oauth-protected-resource/v1/mcp`, `/.well-known/oauth-authorization-server` and `/v1/mcp/setup` on the canonical origin. An unauthenticated POST to `/v1/mcp` should return 401 with a resource metadata challenge. Test sign-in and a read-only tool from each eligible client.

Cognito verifies PKCE and issues resource-bound tokens. SCOPE checks the issuer, audience, client, expiry and tool scope. The OAuth adapter uses short-lived Redis records shared across replicas and returns its issuer in the authorization response. It accepts the exact Claude callback and ChatGPT’s documented stable callback. [OpenAI authentication guide](https://developers.openai.com/apps-sdk/build/auth/)

## Try it

1. “List my verified cloud connections and deployments.”
2. “Show the marketplace prices for A10G and estimate 180 seconds on one GPU. Is there a cheaper option?” Market quotes can include interruptible spot capacity. Prices and actual runtime vary by provider.
3. “Run my selected deployment once on this connection with empty input.” Confirm the billable tool call in your client. The tool obtains a connection-specific estimate before submission and returns the job ID. For a retry, reuse the same request ID and parameters.
4. “Check that job's progress and last ten log lines.” Call again for updated status. Progress shows provider state when available.
5. “Give me the download link for that completed job.” Treat signed links as private. Local-storage downloads require SCOPE authorization.

### Universal GPU tools

| Task | Tools |
| --- | --- |
| Compare regional market prices, find configured capacity or estimate a runtime | `gpu_list_all`, `gpu_find_cheapest`, `gpu_estimate_cost` |
| Preview or submit a job, inspect it, read logs, cancel, get output or list recent jobs | `gpu_run_job`, `gpu_job_status`, `gpu_job_logs`, `gpu_job_cancel`, `gpu_get_output`, `gpu_list_jobs` |
| Connect accounts and manage workspace usage | `gpu_list_providers`, `gpu_add_provider`, `gpu_set_preferences`, `gpu_spending_summary` |

The original seven `scope_*` tools remain available. For automatic routing, give the model a deployment name or an approved `image@sha256:…`. An image run prepares a reusable deployment in the workspace. SCOPE compares estimates for the actual image, GPU count, timeout, region and purchasing mode. Failed connection checks are reported separately. The assistant supplies a stable `request_id` for each submission. A preview can prepare the deployment and does not submit a job.

Marketplace prices are regional observations refreshed by the API. The connections view shows verified runner rates and AWS pool rates. Availability can be unknown until a provider admits a job. Rates are per GPU-hour in USD. A quote covers GPU compute; providers can also charge for idle instances, disks and networking.

Workspace administrators can set preferences from chat. Universal runs default to cheapest, allow Spot, cap each job at $10, cap daily reserved and recorded GPU compute at $100 UTC, and use a 60-minute timeout for image runs. The fastest strategy compares estimated runtime plus cold start. Reliable selects on-demand pools. Overlapping jobs reserve budget in PostgreSQL. A deployment retains its configured timeout. Regional availability, provider fees and actual throughput can differ from estimates.

For local clients, `gpu_add_provider` can register a connection using its name and region (plus the runner role ARN for AWS). Pairing files are written privately in `~/.gpu-mcp/providers`; provider credentials belong on the runner host. Hosted clients perform account pairing through the workspace settings. `gpu_get_output` with `download: true` on a local client saves the archive under `~/.gpu-mcp/outputs`. Hosted clients receive a download link. Paired runners upload captured model log tails at settlement; AWS supports live CloudWatch logs. [Provider setup](../../deploy/provider-runner/RUNNER.md)

### Install the command on another computer

Build a distributable from the repository root:

```sh
pnpm -r --filter @scope/mcp... run build
pnpm --filter @scope/mcp run package
```

Copy the resulting `apps/mcp/dist/scope-mcp-0.1.1.tgz` to the other computer. Install Node.js 20.19+ and run the commands below in the folder containing the archive:

```sh
npm install --global ./scope-mcp-0.1.1.tgz
gpu-mcp setup
```

The archive includes both `gpu-mcp` and `scope-mcp`. In a stdio client, select `gpu-mcp` as the command. On Windows you can also use `node` with the full path to `@scope/mcp/index.js` under the directory printed by `npm root -g`.

`gpu-mcp init` creates `~/.gpu-mcp/config.json` for optional preferences and the local download directory. Re-run it to apply the specified preferences to the signed-in workspace. For example:

```json
{
  "preferences": {"budget_limit_per_job": 5, "budget_limit_daily": 20, "default_strategy": "cheapest"},
  "storage": {"output_dir": "~/.gpu-mcp/outputs"}
}
```

Public Docker Hub tags are resolved to a digest before admission. Your runner must already approve that digest. For private registries, supply the approved image digest or select the deployment by name.

### Operator rollout

Apply the included Drizzle migration through the normal migration step, deploy the API and dashboard, and rebuild paired runners from the updated archive. Republish the AWS GPU worker image to enable per-job command overrides there. RunPod requires a verified runner with a RunPod API v2 key, Secure Cloud GPU capacity, a Python 3 model image and an S3 output bucket. Set `RUNPOD_API_KEY` on the price collector if you want RunPod regional marketplace listings as well as runner quotes. The ChatGPT transport additionally needs the OAuth setup above.
