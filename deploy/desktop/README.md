# Remote GPU desktops

Open a Linux desktop in a browser on Windows, macOS or Linux. The GPU and temporary disk belong to the workspace's connected cloud account. One administrator sets up a gateway for each connection. Developers then launch desktops from the dashboard or CLI.

## Use a desktop

1. Sign in to SCOPE and choose **GPU desktops**. Select a template and an online machine. The list shows the provider, region, GPU count and hourly price for the entire machine.
2. Choose an idle timeout and a maximum duration. Select **Start GPU desktop**. Provisioning includes obtaining capacity and pulling the image. The session becomes ready after the gateway can reach the display.
3. Select **Open desktop in browser**. Use the terminal to run `nvidia-smi` or use a template application. Put files you want to keep in the **Workspace** folder.
4. On the session page, select **Download Workspace files** while the desktop is running. Check the downloaded archive, then select **Stop desktop**. Closing the tab leaves the session running until stopped, idle or expired.

With a signed-in personal CLI identity:

```sh
scope desktop templates
scope desktop offers
scope desktop start --connection CONNECTION_ID --gpu A10G --template base --idle 15 --hours 1
scope desktop status
scope desktop connect SESSION_ID
scope desktop stop SESSION_ID
```

Replace the connection and GPU with an actual offer. Starting from a headless machine? Add `--no-open` to start, then open the session from your laptop's dashboard. An existing personal CLI key may need reissuing with desktop permissions. The read scope lists sessions and prices. Operating a session requires the write scope. Each person can have one active desktop in a workspace. Workspace concurrency and spending limits also apply.

## Set up the control plane

Build the API, dashboard and CLI from the same revision. Back up the database and apply the migrations before routing requests to the updated API. For a checkout with the intended `DATABASE_URL` configured, run `pnpm --filter @scope/db migrate`. Migration 0017 creates the session tables and templates. Cloud connections require the existing hosted workspace configuration. [Hosted deployment guide](../hosted/README.md)

By default the viewer opens at the paired HTTPS gateway. To embed approved gateways, build the dashboard with `NEXT_PUBLIC_DESKTOP_FRAME_ORIGINS` set to a comma-separated list of exact HTTPS origins. Embedding expects the dashboard and public API to share an origin. The gateway streams directly to the browser, so the API does not need WebSocket ingress.

## Build a desktop image

Use a Linux amd64 builder with Docker Buildx, registry push access and enough disk for your chosen template. From the repository root, set `IMAGE` to a repository you control:

```sh
export IMAGE=ghcr.io/YOUR_ORGANIZATION/scope-desktop
docker buildx build --platform linux/amd64 --target base -f deploy/desktop/image/Dockerfile -t "$IMAGE:base" --push .
docker buildx imagetools inspect "$IMAGE:base"
```

Copy the published `registry/repository@sha256:…` digest into the gateway config. Repeat with another target as needed.

| Template ID | Build target | Workspace |
| --- | --- | --- |
| `base` | `base` | XFCE, terminal, file manager, Chrome and VS Code |
| `3d` | `three-d` | Blender |
| `video` | `video` | Kdenlive, FFmpeg and VLC |
| `ml` | `ml` | CUDA PyTorch, TensorBoard and JupyterLab |
| `ai-art` | `ai-art` | ComfyUI, AUTOMATIC1111 and Fooocus |

The display uses a virtual framebuffer. CUDA applications access the physical GPU. The guest has loopback networking only. Package downloads, model downloads and internet browsing inside a session require an operator-prepared alternative environment. Bake licensed assets and dependencies into your image before approving its digest. For AI images, put ComfyUI checkpoints in `/opt/comfy/models/checkpoints`, AUTOMATIC1111 weights in `/opt/automatic1111/models/Stable-diffusion`, and Fooocus checkpoints and their auxiliary files under `/opt/fooocus/models`. Include the VAE approximation files, prompt expansion weights and text encoder caches required by the workflows you enable. Start only the AI application you need to conserve VRAM. Chrome and VS Code require a host configuration that supports their unprivileged browser sandbox. Review each bundled application's and model's redistribution terms before publishing your image.

## Pair a gateway

1. Verify a cloud connection in **Settings → Cloud connections**. Interactive desktops need a persistent Linux gateway with its own provider permissions and private state directory. A SCOPE Batch queue or job runner alone cannot serve a display.
2. Assign the gateway a DNS name and a TLS reverse proxy reachable by workspace browsers. Only the proxy needs public HTTPS. For example, a Caddyfile for a real hostname can contain:

   ```caddy
   desktop.example.com {
       reverse_proxy 127.0.0.1:6080
   }
   ```

   Restrict VM SSH to the gateway's network. Keep VNC and the gateway's local listener private. Exclude WebSocket protocol headers and request bodies from proxy logs because they can contain single-use access tickets.
3. An administrator opens **GPU desktops → Pair a desktop gateway**, selects the verified connection, enters the gateway origin and downloads the pairing file. Alternatively, an administrator credential can run:

   ```sh
   scope desktop pair CONNECTION_ID --gateway https://desktop.example.com --out desktop-pairing.json
   ```

   Transfer the file privately to the dedicated Linux gateway user. Keep it, its state database, its SSH keys and provider credentials accessible only to that user. Pairing again replaces the credential and requires all existing desktops on the connection to have stopped.
4. Install Python 3.10+, Git, OpenSSH client and your provider tools on the gateway. From this directory:

   ```sh
   python3 -m venv .venv
   . .venv/bin/activate
   python -m pip install 'aiohttp>=3.13.3,<4'
   git clone --branch v1.6.0 --depth 1 https://github.com/novnc/noVNC.git novnc
   cp gateway.example.json gateway.json
   chmod 600 desktop-pairing.json gateway.json
   ```

5. Configure one or more pools. Specify the exact instance type, provider accelerator name, number of cards, VRAM per card, available disk, the whole-machine **on-demand USD/hour**, and the approved digest for each template. Use the provider's current regional price. Offers are administrator quotes from online gateways. The provider confirms capacity at launch.

| Provider | Gateway configuration |
| --- | --- |
| AWS | Install `skypilot[aws]==0.15.0` in the venv and configure the AWS CLI. Confirm `aws sts get-caller-identity` is the account on the pairing. The gateway identity needs SkyPilot EC2 provisioning and teardown permissions. The example machine is `g5.xlarge` with one `A10G`. |
| Google Cloud | Install `skypilot[gcp]==0.15.0`, configure gcloud and its application default credentials for the paired project. Enable Compute Engine and obtain regional GPU quota. Select the matching GCE machine type and GPU. |
| Azure | Install `skypilot[azure]==0.15.0` and Azure CLI. Select the subscription with `az account set --subscription YOUR_SUBSCRIPTION`. Check regional GPU-family vCPU quota for the selected VM size. |
| Lambda | Install `skypilot[lambda]==0.15.0` and configure the gateway user's Lambda Cloud credentials for SkyPilot. Use a Lambda instance type available in the paired region and its supplied disk capacity. |
| CoreWeave | Install kubectl. Apply `coreweave.yaml` with a cluster administrator, then use a gateway-only kubeconfig bound to the supplied service account. Set top-level `context` and `namespace` in gateway.json. For each pool set `nodeSelector` with `topology.kubernetes.io/region` equal to the paired region and an actual cluster GPU-class label. Verify NVIDIA device plugin, network-policy enforcement and registry pull permissions in that namespace. |

For a VM provider, install the specified package with `python -m pip install 'skypilot[aws]==0.15.0'`, replacing the extra as appropriate. Run `sky check aws` (or the chosen provider) and `sky show-gpus` as the gateway user. Use a dedicated local SkyPilot installation with the same SSH configuration for launch and teardown. Provisioned VM images need NVIDIA drivers, Docker, NVIDIA Container Toolkit and registry pull access. For AWS, Azure and Google Cloud, a pool can set a SkyPilot-compatible `vmImage` if the default image does not supply them. Configure private registry access on the host or via Kubernetes image pull secrets. Keep cloud credentials outside the guest.

6. Start the gateway under a service supervisor with automatic restart, using persistent home and state directories:

   ```sh
   .venv/bin/python gateway/server.py desktop-pairing.json gateway.json --novnc "$PWD/novnc" --state "$HOME/.scope-desktop"
   ```

   Use a separate state directory and port for each paired gateway. Refresh **GPU desktops**, choose a short session on an approved machine, verify `nvidia-smi` inside the browser, export a small file and stop. Confirm the instance or pod has disappeared in the provider console.

## Session costs and recovery

SCOPE estimates compute from provisioning through confirmed teardown. Your provider determines billable time and additional disk, network and tax charges. An idle timer measures keyboard and pointer inactivity, including while a compute task is running. The hard deadline starts at admission. Both the agent and the guest enforce deadlines. A restart resumes teardown from the SQLite state. Keep the gateway online until a stop is confirmed. Provider outages, inaccessible credentials or an offline gateway can delay resource deletion and billing can continue.

If an offer is missing, check pairing, the verified connection, GPU memory and disk requirements, gateway logs, and the configured image digest. If a desktop stalls, inspect `sky status` and `sky logs CLUSTER` or `kubectl describe pod POD`. The resource name is `sd-` followed by the session UUID without hyphens. To recover manually, verify the exact session and cloud account, then run `sky down CLUSTER` or delete that specific pod in the paired namespace. Restart the gateway to reconcile its state.
