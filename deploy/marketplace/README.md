# GPU marketplace

The public `/v1/hardware` response groups published GPU models and machine configurations by AWS, Google Cloud, Azure, CoreWeave and Lambda. Each group links to its provider specifications. Model variants, previous-generation families and explicitly retired series can appear here. The separate `deploymentTypes` list describes requestable GPU types. Scheduling additionally requires a compatible configured pool, regional quota and capacity.

To refresh the checked-in hardware directory, install Python packages `requests` and `beautifulsoup4`, run `python apps/api/scripts/refresh-hardware.py` from the repository root, review the provider changes and rebuild the API. Regional quotes refresh independently. When Lambda credentials are absent, the feed uses published per-GPU rates and leaves regional inventory unknown.

From the repository root, install dependencies, build and apply the migration. Run the API in one terminal.

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm db:migrate
pnpm --filter @scope/api dev
```

In a second terminal, use the linked CLI or replace `scope` with `node apps/cli/dist/index.js`.

```powershell
scope gpus
scope gpus a100-80gb
scope gpus --provider azure --max-price 3 --vram 40
scope estimate my-model
scope run my-model --cheapest --max-price 3 --wait
scope jobs get <job_id>
```

Spot recovery, model integration and batch scheduling are documented in [Spot jobs and recovery](spot.md).

## Prices and placement

`GET /v1/gpus`, `/v1/gpus/:type`, `/v1/providers` and the `offers` array in `/v1/pricing` expose the latest snapshots. GPU query parameters are `provider`, `maxPrice` and `vram`. Prices are provider rates in USD per GPU-hour. SCOPE is free. Details include full on-demand node price, card count, region, source, observation time and freshness. Unknown inventory means capacity is determined at scheduling time. Global CoreWeave tariffs carry no regional stock claim.

The API refreshes at startup and every two minutes. Successful refreshes atomically replace the feed's snapshot. An upstream outage preserves its timestamp. Routing excludes unavailable inventory and quotes older than 15 minutes. AWS uses Linux shared-tenancy prices and the highest current Linux Spot quote across zones. Azure uses Linux consumption meters. Lambda reports actual regional stock. GCP combines hourly CPU, RAM and accelerator SKUs and omits ambiguous combinations.

Submission and estimation accept the same options.

```json
{
  "deploymentId": "dep_<uuid>",
  "input": {},
  "options": {
    "mode": "cheapest",
    "allowedProviders": ["gcp", "lambda"],
    "allowedRegions": ["us-central1", "us-west-1"],
    "maxPricePerHour": 3,
    "allowSpot": true
  }
}
```

The hourly cap covers **all requested GPUs**. Whole-node executors require an exact card-count match. AWS Batch supports sharing a node. Balanced routing gives equal weight to normalized price and projected time to result. Fastest prefers confirmed capacity, then projected time. Cheapest minimizes hourly price. Spot requires a spot tariff and pool. Runtime estimates scale a reference workload by width, height and steps. Job details show the locked cloud rate, estimated compute cost at the provider rate, and savings percentages against comparable quotes. A missing baseline yields `null`. A negative value indicates a premium. Disk, network, provisioning and negotiated discounts can affect the provider invoice.

Scheduler inventory is observed every two minutes independently of prices. The API checks AWS Batch queues and ECS GPU resources, Azure Batch pools and idle nodes, GCP zonal machine/accelerator offerings, and matching CoreWeave nodes and GPU reservations. These probes need read access to their respective resources. A fresh tariff can have unknown stock. Lambda supplies its inventory directly with its instance-type response.

## Enable providers

Set `SCOPE_MARKET_CONFIG_FILE` to an absolute JSON path. Restart the API after changing the file. Start with regional catalog feeds and add execution pools after provisioning them.

```json
{"awsRegions":["us-east-1"],"azureRegions":["eastus"],"gcpRegions":["us-central1"],"pools":[]}
```

Omit `gcpRegions` to compare prices across the Google Cloud regions listed for each supported machine series. SCOPE matches regional Billing Catalog rates to a complete VM, including mandatory local SSD, and displays the cost per GPU. H200 and B200 have Spot quotes where Google publishes them. GB200, GB300 and VR200 use reservations or commitments. Execution requires a configured pool. [Google Cloud consumption options](https://docs.cloud.google.com/compute/docs/accelerator-optimized-machines) · [GPU locations](https://docs.cloud.google.com/compute/docs/gpus/gpu-regions-zones)

Replace the example pool identifiers, node selectors, cold-start estimates and registry names with values from your accounts. Each pool must be able to pull the deployment's image. For private Artifact Registry or ACR images, authenticate Docker and use `scope deploy --repository <full-image-repository>`. A private ECR deployment requires ECR pull access on every pool intended to run it. [Pool configuration examples](pools.example.json)

| Provider | Configuration |
| --- | --- |
| AWS | Keep the Phase 4 `SCOPE_AWS_CONFIG_FILE`. Grant Pricing GetProducts and EC2 DescribeInstanceTypes, DescribeInstanceTypeOfferings and DescribeSpotPriceHistory. Each Batch queue targets one instance type. Publish the updated GPU launcher before using T4, L4, H100 or H200 queues. Mark an exclusively Spot-backed queue with `spot: true`. |
| GCP | Enable Compute Engine, Batch, Cloud Billing Catalog, Artifact Registry and Cloud Storage. Configure ADC with Batch job lifecycle permissions, service-account actAs, bucket access and URL signing. A restricted `SCOPE_GCP_BILLING_KEY` enables catalog-only discovery. Use a Batch-compatible GPU VM image with NVIDIA drivers, Docker, NVIDIA Container Toolkit, Python 3 and registry credentials. The VM service account needs Batch agent and registry pull access. Specify `accelerator` for N1 attached GPUs. Optional `skuComponents` and `spotComponents` contain a full node bill of materials as arrays of `{"sku":"<Cloud Billing SKU ID>","quantity":1}`. |
| Azure | Configure an Azure identity for Batch job/task management, pool/node reads, Blob access and user-delegation SAS issuance. Use one Linux GPU pool per VM SKU and purchase model with one task slot per node. Provision Docker, NVIDIA runtime, Python 3 and ACR pull authentication for the trusted host task. Dispatch checks VM size and dedicated/Spot pool configuration. |
| CoreWeave | Supply kubectl, a Kubernetes context and namespace, Job/Pod permissions, a hardware and capacity-class node selector, and an optional image pull secret. The uploader image needs sh, tar and curl. Apply admission and network policies to isolate workloads and block access to metadata and the control plane. Allow the uploader to reach S3. Match the published node product ID and full GPU count. |
| Lambda | Set `LAMBDA_API_KEY`, an existing SSH key name, region and instance type. Use a Linux cloud-init image with Docker, NVIDIA runtime, Python 3 and registry pull credentials. The API launches a named VM, checks its output receipt and requests termination after settlement. Ambiguous launches are recovered by unique job name. |

CoreWeave and Lambda use S3. The API identity needs object read/write and bucket listing to distinguish missing objects. GCP uses GCS, and Azure uses Blob. Each uploader receives object-scoped URLs. Temporary signer credentials can shorten URL lifetimes. Keep the API running to reconcile jobs and release cloud resources. Dispatch, metering and cleanup state persist across restarts.
