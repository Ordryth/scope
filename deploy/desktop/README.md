# GPU desktops

Use your connected cloud GPU from a browser. Starting a desktop provisions a temporary workload in the selected account. The cloud provider bills that account.

## Start a desktop

1. Sign in and open **GPU desktops**. If the workspace has no cloud connection, use **Cloud connections** to verify an account.
2. Find the GPU you want and check its cloud account, region and hourly rate. Select **Start** on that row. SCOPE uses the base desktop image when available or another compatible image approved for the connection. The provider confirms capacity at launch.
3. Select **Open desktop in browser** when the session is running. Run `nvidia-smi` in the terminal to check the hardware. Dashboard sessions stop after 60 minutes idle or 4 hours total. Use the CLI to customize either limit. Returning to **GPU desktops** reopens your active session. Use **All desktops** to see your history.
4. Save your work in **Workspace**. Select **Download Workspace** in the viewer before stopping. The browser accepts compressed archives up to 512 MiB. **Stop desktop** releases the workload and discards its temporary disk. Closing the browser leaves the workload running until its idle timer or deadline.

From a signed-in CLI:

```sh
scope desktop gpus
scope desktop templates
scope desktop start --connection CONNECTION_ID --gpu GPU_TYPE --template base --idle 15 --hours 1
scope desktop status
scope desktop connect SESSION_ID
scope desktop stop SESSION_ID
```

Copy the connection ID and GPU from the first command. A personal identity with `desktop:read` and `desktop:write` can manage its own sessions. Each user can have one active desktop per workspace. Workspace spending and concurrency limits apply across desktops and jobs.

## Control plane setup

Deploy the API, dashboard, provider runners and GPU worker from the same revision. Before upgrading, stop active legacy sessions and confirm provider teardown. Migration 0018 checks this condition, retains session history and removes the obsolete pairing table. Apply it with `pnpm --filter @scope/db migrate` against the intended database.

Configure these API environment variables once for the installation:

| Variable | Value |
| --- | --- |
| `SCOPE_PUBLIC_ORIGIN` | Public HTTPS origin serving the dashboard and `/v1`. Both the browser and the cloud workload must reach it. |
| `SCOPE_DESKTOP_TURN_URL` | A public TURN endpoint, for example `turns:turn.example.org:443?transport=tcp`. |
| `SCOPE_DESKTOP_TURN_SECRET` | The TURN service's REST-auth shared secret, at least 32 characters. Supply it through the platform's secret store. |
| `SCOPE_DESKTOP_IMAGES` | JSON mapping template IDs to published `ghcr.io/ordryth/scope-desktop@sha256:…` digests. Connections can explicitly approve their own image repository as described below. |

Use a TURN service that supports time-limited HMAC credentials (for example, coturn with `use-auth-secret`). Configure its public relay address, TLS certificate, relay port range, quotas and private/loopback peer restrictions. The browser and the workload both need outbound access to it. The API exchanges SDP and issues per-session credentials. Display and file data travel over DTLS-encrypted WebRTC data channels. VNC uses a private Unix socket. The hosted Terraform entry point accepts `desktop = { images = {...}, turn_url = "...", turn_secret_arn = "..." }`; use a Secrets Manager plaintext secret encrypted with the AWS-managed key. [Hosted deployment guide](../hosted/README.md)

## Cloud connections

| Connection | Execution |
| --- | --- |
| AWS | SCOPE assumes the verified role and launches an on-demand job in its configured Batch queue. Update the existing customer stack and its worker image. The worker mounts the guest and the signaling companion separately. No additional EC2 or inbound network permission is needed. |
| Google Cloud | The existing provider runner submits a Google Batch job in the configured project and region. The GPU boot image needs Docker and NVIDIA drivers. The job requests the desktop disk at launch. |
| Azure | The runner creates a job and task in the existing GPU Batch pool. Use a dedicated task slot per node. If the pool API omits the OS disk size, set the actual `desktop.diskGb` in `runner.json`. |
| CoreWeave | The runner creates a Kubernetes Job with a native sidecar, the pool's GPU node selector and an ephemeral workspace. Apply `kubectl --context CONTEXT -n NAMESPACE apply -f deploy/desktop/coreweave.yaml` in the runner namespace. Use a cluster with native sidecars and enforced NetworkPolicy. Allow the runner to read that named policy. Check other policies in the namespace for additive egress grants. |
| Lambda Cloud | The runner launches a dedicated instance using the configured image, key and region, and terminates it on stop. Default disk capacity comes from the provider's instance-type inventory. |

`GET /v1/desktop/gpus` returns the verified connections and their GPU offers. Each offer includes the machine type, region, VRAM per card, hourly USD and compatible templates. The `available` field indicates whether the pool is enabled for desktops.

The list uses the connected pool's configured on-demand rate multiplied by its GPU count. Existing AWS and Google Cloud machine choices reflect the connected pools. A quote cannot reserve physical capacity. RunPod remains available for batch jobs.

For private images, set `customer_trust.desktop_images` in the AWS runner stack, or add the following to the existing provider runner's `runner.json`. Replace the example with a published digest and the actual machine disk size:

```json
{"desktop":{"diskGb":100,"images":{"base":"registry.example.org/scope-desktop@sha256:REPLACE_WITH_DIGEST"}}}
```

For AWS private ECR, use the worker's configured registry. For the other providers, set pull access on the execution pool. Only administrators approve image digests. A normal job's model image approval does not authorize a desktop image.

## Build a desktop image

Use a Linux amd64 builder with Docker Buildx, registry push access and enough disk for your chosen template. From the repository root, set `IMAGE` to a repository you control:

```sh
export IMAGE=ghcr.io/YOUR_ORGANIZATION/scope-desktop
docker buildx build --platform linux/amd64 --target base -f deploy/desktop/image/Dockerfile -t "$IMAGE:base" --push .
docker buildx imagetools inspect "$IMAGE:base"
```

Record the published `registry/repository@sha256:…` digest under its template ID. Repeat with another target as needed.

| Template ID | Build target | Workspace |
| --- | --- | --- |
| `base` | `base` | XFCE, terminal, file manager, Chrome and VS Code |
| `3d` | `three-d` | Blender |
| `video` | `video` | Kdenlive, FFmpeg and VLC |
| `ml` | `ml` | CUDA PyTorch, TensorBoard and JupyterLab |
| `ai-art` | `ai-art` | ComfyUI, AUTOMATIC1111 and Fooocus |

The display uses a virtual framebuffer. CUDA applications access the physical GPU. Docker guests have loopback networking only. CoreWeave pods use the namespace egress policy. Package downloads, model downloads and internet browsing inside a session require an operator-prepared alternative environment. Bake licensed assets and dependencies into your image before approving its digest. For AI images, put ComfyUI checkpoints in `/opt/comfy/models/checkpoints`, AUTOMATIC1111 weights in `/opt/automatic1111/models/Stable-diffusion`, and Fooocus checkpoints and their auxiliary files under `/opt/fooocus/models`. Include the VAE approximation files, prompt expansion weights and text encoder caches required by the workflows you enable. Start only the AI application you need to conserve VRAM. Chrome and VS Code require a host configuration that supports their unprivileged browser sandbox. Review each bundled application's and model's redistribution terms before publishing your image.

## Time limits and recovery

Idle shutdown measures keyboard and pointer activity, including while a program is computing. The hard deadline starts at admission. Provisioning has a 20-minute deadline. AWS Batch uses a named Step Functions execution for retry-safe submission. The other providers use the connection runner and its persistent PostgreSQL database to retain the launch target and clean up overdue workloads. Lambda launches with ambiguous responses are rediscovered by name.

SCOPE keeps a session in **stopping** while cloud cleanup is outstanding. If access to a provider is lost, restore the role or runner and inspect the cloud console. The AWS Batch job and other provider resources use `scope-SESSION_UUID`. Confirm the account and region before manual cleanup. On shared Azure or Kubernetes infrastructure, stopping the workload releases its task or pod; the provider's pool autoscaling settings determine when nodes shut down. Session totals estimate compute. Storage, network and other provider charges can differ.
