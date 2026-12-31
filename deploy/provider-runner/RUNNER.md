# Connect your provider to SCOPE

In the hosted dashboard open **Settings → Cloud connections**, add Google Cloud, Azure, CoreWeave, Lambda or RunPod, and enter the region of your GPU resources. Save the one-time pairing.json download in a private folder. Download and extract the provider-runner source archive into a separate folder. Run the following commands from the extracted directory.

## Prepare the GPU account

Use one dedicated on-demand GPU pool, one pairing and one persistent PostgreSQL 15 database per runner. SCOPE sends work over outbound HTTPS. The provider and storage credentials are read on your runner. Compute, networking and storage charges go to the accounts you configure.

| Provider | Prepare before pairing |
| --- | --- |
| Google Cloud | Enable Batch, Compute Engine and Cloud Storage in your project. Give the runner application default credentials with Batch job creation/read/delete, zonal inventory access, permission to use the VM service account, and permission to sign GCS read/write URLs. Supply a Batch-compatible Linux GPU boot image with NVIDIA drivers, NVIDIA Container Toolkit, Docker, Python 3 and registry pull access. Set the VM service account, machine type, region and bucket. |
| Azure | Provide Azure Identity credentials for your tenant such as AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET. Use a dedicated Linux GPU Batch pool with one task slot per node, Docker, NVIDIA runtime, Python 3 and registry access. Grant Batch job/task management and pool/node reads, plus Blob access and permission to generate user-delegation SAS URLs. Set the Batch endpoint, pool, storage account and container. |
| CoreWeave | Install kubectl and configure a context and dedicated namespace with Job/Pod access, node reads and permission to list pods for capacity checks. Specify the GPU node selector, image pull secret if required and a trusted uploader image containing sh, tar and curl. Configure an Amazon S3 bucket and scoped AWS credentials for output. Isolate model pods from service-account credentials and metadata through cluster policies. |
| Lambda | Set LAMBDA_API_KEY on the runner. Register the SSH key named in your config and select an instance type in its actual region. Use an image with cloud-init, Python 3, Docker, NVIDIA runtime and registry access. Configure an Amazon S3 bucket and scoped AWS credentials for output. |
| RunPod | Set RUNPOD_API_KEY privately on the runner with access to the v2 GPU catalog and pod lifecycle. Set pool.region to the data center ID and pool.instanceType to the exact GPU catalog ID. Set modelCommand to the executable and its arguments inside the approved Python 3 image. Set hourlyMicros to the maximum allowed price per GPU-hour in millionths of USD. Provide an S3 bucket and scoped output credentials. The runner rechecks regional capacity and rate before launching. Pods terminate when the supervisor exits and have a provider-side stop deadline. |

## Start the runner

1. Install Node 22 and pnpm 8.15.9. Install dependencies and build the runner.

   ```sh
   pnpm install --frozen-lockfile
   pnpm -r --filter @scope/api... run build
   ```

2. Choose **Download runner.json** for your saved connection. The draft includes your provider and region. For offline setup, copy your provider’s example from `deploy/marketplace/pools.example.json` into the `pool` field. Replace every placeholder. Use `spot: false`. Set the approved model image by immutable digest. Set `vram` to memory per GPU and `hourlyMicros` to your on-demand USD rate per GPU-hour multiplied by one million. For a four-GPU node at $8/hour, enter 2000000. The hosted estimate is a timeout ceiling at this configured rate.

   ```json
   {
     "pool": {
       "id": "my-gcp-l4",
       "provider": "gcp",
       "region": "us-central1",
       "instanceType": "g2-standard-4",
       "gpu": "l4",
       "cards": 1,
       "coldStartSeconds": 120,
       "spot": false,
       "registries": ["us-central1-docker.pkg.dev"],
       "project": "YOUR_PROJECT",
       "serviceAccount": "batch@YOUR_PROJECT.iam.gserviceaccount.com",
       "bootImage": "projects/YOUR_PROJECT/global/images/YOUR_GPU_IMAGE",
       "bucket": "YOUR_OUTPUT_BUCKET"
     },
     "vram": 24,
     "hourlyMicros": 1000000,
     "trustedImages": ["YOUR_REGISTRY/YOUR_MODEL@sha256:YOUR_64_HEX_DIGEST"]
   }
   ```

3. Set DATABASE_URL to your dedicated runner database, migrate it, and start polling. On PowerShell use `$env:DATABASE_URL = 'postgresql://...'`. Protect and back up the database. It records provider job IDs, preventing an ambiguous API response from launching the same VM again.

   ```sh
   export DATABASE_URL='postgresql://USER:PASSWORD@HOST:5432/scope_runner'
   node apps/api/dist/provider-runner.js --check /private/path/pairing.json runner.json
   pnpm --filter @scope/db migrate
   node apps/api/dist/provider-runner.js /private/path/pairing.json runner.json
   ```

4. The `--check` command reads provider inventory and checks output URL signing without provisioning a GPU. The polling command pairs the runner. In the dashboard test the connection. Create a deployment with the approved image, GPU type and whole-node card count. Select this connection when estimating and submitting. A successful run produces a download link and a workspace usage record. Queue and execution time depend on provider capacity. Confirm your first real job against your provider console.

Keep the runner online to execute jobs, reconcile cancellations, release resources and renew download links. Run it under a process supervisor. Reuse the same database after a restart. If a runner is lost during a job, inspect the provider console for remaining resources. To replace credentials or infrastructure, finish active work and pair a new connection with its own database. AWS continues to use the native IAM role connection.
For the CLI, build the included client with `pnpm --filter @scope/cli build`. Use `scope connections` to find an ID, then `scope estimate MODEL --connection ID` or `scope run MODEL --connection ID --wait`.

### Verify a paired GPU

Build the CUDA smoke model from `apps/worker/smoke/gpu/Dockerfile` and push it to a registry the selected runner can pull from. Approve the immutable digest in `trustedImages` and create a deployment using that digest and the runner’s GPU type and card count. With the runner online, replace `MODEL`, `CONNECTION_ID` and `UNIQUE_RUN_ID` below. Use a new request ID for each intended verification.

```sh
scope connections
scope estimate MODEL --connection CONNECTION_ID
scope run MODEL --connection CONNECTION_ID --no-spot --request-id UNIQUE_RUN_ID --wait
```

Open the completed job in the dashboard, download its archive and check `result.json` for the GPU name and `gpuValue` equal to 42. Match the execution to your provider console and its usage entry in SCOPE. Repeat with a separate deployment and connection for each provider you want to verify.
