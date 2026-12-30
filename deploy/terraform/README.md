# SCOPE GPU infrastructure

Use Terraform 1.11+ (1.x) and AWS credentials for the target account. The deployment identity needs permissions for the declared services, including IAM role creation and passing, AWS Budgets and first-use creation of the Batch service-linked role.

For a hosted workspace, follow the [AWS runner setup guide](https://scope.imagica.co.in/setup/cloud#aws). It provides the stack and model source, the dev launcher tags, and the steps to set `customer_trust.first_job_image` to the approved CUDA smoke image digest in your model repository. Existing stacks can omit this optional field until they enable the dashboard example.

## Deploy

Run from the repository root with PowerShell. Check that the account printed by STS is the intended development account.

```powershell
cd deploy/terraform
aws sts get-caller-identity
terraform init
terraform plan "-var-file=environments/dev.tfvars" "-out=dev.tfplan"
terraform apply dev.tfplan
terraform output
```

Plain `terraform apply` uses the dev defaults in the default workspace. Keep using that workspace for dev. For production, select the production account credentials and a separate workspace:

```powershell
terraform workspace select -or-create prod
terraform plan "-var-file=environments/prod.tfvars" "-out=prod.tfplan"
terraform apply prod.tfplan
```

Return to dev with `terraform workspace select default`. The initial backend stores state locally. For a shared deployment, configure an encrypted remote backend with access control and locking before the first apply, or migrate existing state with `terraform init -migrate-state`.

| Setting | Dev | Prod |
| --- | --- | --- |
| On-Demand GPU pool | g5.xlarge, 20 max vCPUs (five A10G hosts) | p4d.24xlarge, 480 max vCPUs (five eight-card A100 hosts) |
| Minimum capacity | 0 | 0 |
| NAT gateways | 1 shared across AZs | 1 per AZ |
| PostgreSQL 15 | External by default, optional db.t3.micro | Private Multi-AZ db.m6g.large |
| Worker log retention | 14 days | 90 days |
| Monthly account spend notification | USD 100 | USD 2,000 |

The default region is us-east-1. Terraform selects two standard AZs offering at least one configured GPU type. Override `availability_zones` to choose specific zones. Check regional On-Demand G and P vCPU quotas before submitting jobs. Offerings indicate hardware support, while available capacity varies. Batch progressive allocation may exceed the configured maximum by one instance. NAT gateways, public IPv4 addresses, secrets and enabled RDS instances incur idle charges.

Set `alert_email` when planning and confirm the SNS email subscription to receive notifications. Failed events for this Batch queue feed a one-minute CloudWatch alarm. AWS Budgets checks actual account-wide spend periodically and sends a notification after the threshold is crossed. Spending can continue beyond that amount.

## Run the API on Batch

Use AWS CLI v2 with Batch `scalingPolicy` support on the Terraform machine. Terraform configures the Batch scale-down delay through the CLI using the same AWS account. Dev has zero additional idle delay and prod uses 20 minutes. Batch controls scale-out timing. Cold starts can take several minutes.

From the repository root in PowerShell, export the applied configuration:

```powershell
$config = terraform "-chdir=deploy/terraform" output -json aws_executor
if ($LASTEXITCODE -ne 0) { throw "Terraform outputs unavailable" }
$path = [IO.Path]::GetFullPath('.env.aws-config.json')
[IO.File]::WriteAllText($path, ($config -join [Environment]::NewLine))
$env:SCOPE_AWS_CONFIG_FILE = $path
$repo = terraform "-chdir=deploy/terraform" output -raw ecr_repository_url
$registry = $repo.Split('/')[0]
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $registry
```

Publish the launcher and smoke model once. The launcher streams model output to CloudWatch. Keep launcher releases in the worker repository. The CLI discovers its separate immutable model image repository through the exported `aws_executor.repository` setting. After a Terraform upgrade, export the JSON again and restart the API.

```powershell
docker buildx build --platform linux/amd64 --provenance=false --push -t "${repo}:phase8-spot-v1" -t "${repo}:gpu-catalog-v1" apps/worker/gpu
docker buildx build --platform linux/amd64 --provenance=false --push -t "${repo}:gpu-smoke-v1" apps/worker/smoke/gpu
```

Start PostgreSQL and Redis, run `pnpm db:migrate`, seed your API key following the root README, and run `pnpm dev`. Persist the absolute config path as `SCOPE_AWS_CONFIG_FILE` in the root `.env` for future restarts. With it set, new API submissions use Batch. Keep the API running for reconciliation and the worker process running for terminal webhooks. Removing the setting restores local execution for new submissions.

Create a deployment using the **model image**, e.g. `${repo}:gpu-smoke-v1`, with `gpuType = "a10g"` for dev. Submit via `POST /v1/jobs`. Each GPU pool has one instance type. Dev supports A10G and prod supports A100 40 GB. The API rejects unavailable GPU types, counts, VRAM and Spot requests. The named Standard Step Functions execution preserves the Batch submission response across API restarts.

Only the operator-controlled launcher has the host Docker socket and job role. It checks GPU hardware, pulls the model from Docker Hub or the configured ECR, passes deployment/input variables and runs the entry point. The model gets the assigned devices, a private output volume, 3 CPUs and 6 GiB RAM with networking disabled. Package model assets with the workload. Use dedicated GPU hosts and trusted images for this shared-kernel execution model. Batch job descriptions and workflow history can contain submission overrides; keep credentials out of deployment/input literals.

The launcher uploads up to 4 GiB of tar output and sends a signed POST to SCOPE's API Gateway completion endpoint. SQS delivers the notification to the API, including when running on a laptop. Alternatively configure a reachable HTTPS `SCOPE_CALLBACK_ORIGIN` for a direct callback. The API uses polling to recover missed notifications, verifies terminal Batch state and object metadata, then records usage once. `GET /v1/jobs/:id/logs` returns recent CloudWatch diagnostics. Timeouts apply per attempt, and the Batch timeout has a 60-second minimum. Batch supports up to three attempts for failures and interruptions. AWS does not retry Batch-enforced timeouts.

The authenticated output endpoint redirects to a fresh S3 URL with a requested lifetime of 24 hours. Temporary signing credentials can expire sooner; request the endpoint again to refresh the URL. SCOPE meters Batch attempt runtime at the snapshotted EC2 On-Demand price per GPU plus its fee. Idle EC2 capacity, other AWS services and account discounts contribute separately to the AWS invoice.

Run a **billable** CUDA smoke test against dev:

```powershell
$env:SCOPE_SMOKE_IMAGE = "${repo}:gpu-smoke-v1"
pnpm build
pnpm exec dotenv -e .env -- node apps/api/smoke/batch.mjs
```

The verification submits via Fastify, exercises a CUDA device-memory operation, verifies the downloaded archive and checks that a single usage row matches the returned cost.

Current outputs expire after 30 days. S3 removes noncurrent versions after one additional day and cleans up expired delete markers asynchronously. The optional model bucket retains its assets. Set `enable_model_cache=false` to omit it.

## Verify and clean up

```powershell
terraform fmt -check -recursive
terraform validate
terraform workspace select default
terraform test "-var-file=environments/dev.tfvars"
terraform workspace select -or-create prod
terraform test "-var-file=environments/prod.tfvars"
terraform workspace select default
```

Tests use a mocked AWS provider. A live plan also checks account access and regional offerings. To remove dev resources, empty versioned buckets (including versions and delete markers) and the ECR repository, then run `terraform destroy "-var-file=environments/dev.tfvars"` in the default workspace. Production RDS enables deletion protection and takes a final snapshot when intentionally decommissioned.


### Additional GPU pools

The dev profile adds T4, L4 and L40S queues alongside A10G. Build the current launcher from `apps/worker/gpu` for linux/amd64 and push it to your worker ECR repository as `gpu-catalog-v1` before submitting jobs. Set `additional_gpu_pools` in your tfvars to choose instance types and a vCPU ceiling for each on-demand and Spot compute environment. Set a ceiling large enough for the selected instance. Each queue scales down to zero. A connected workspace reads the queue, GPU and regional price for every pool from the runner configuration. Regional GPU quota, supported subnets and EC2 capacity determine whether a job can start.

Connected AWS Spot estimates use the highest current Linux/UNIX Spot quote across availability zones for the requested instance in the region, divided by the number of GPUs on the host. The API checks the total hourly price for the requested GPUs against the job's price limit. When a Spot quote is unavailable, an eligible on-demand pool can run the job if fallback is enabled.

At completion SCOPE meters the Batch attempt intervals using EC2 price history for the task's availability zone. The job details show the regional estimate when the ECS task or its zonal price history is unavailable. Update existing AWS connection stacks to grant the runner role `ecs:DescribeTasks` and `ec2:DescribeSpotPriceHistory` so both lookups use the same account’s zone names. The cost breakdown estimates AWS compute for the job. SCOPE adds no fee. AWS bills your account for instance uptime and other resources, including storage and network charges.

For customer-funded Spot jobs, apply the current customer stack to grant the runner role access to its workspace checkpoint prefix, then deploy the updated GPU launcher under a new image tag and update the Batch job definition. Enable a Spot pool with adequate regional quota. See [Spot recovery](../marketplace/spot.md) for interruption limits and billing across attempts.

For multiple GPUs on one host, configure an additional pool such as `"g4dn.12xlarge" = 48` (four T4s) or `"g5.12xlarge" = 48` (four A10Gs) in `additional_gpu_pools`. Each requires at least 48 regional G-instance vCPUs and a GPU-capable subnet. Set **GPUs per job** on the deployment or use `scope deploy --gpu-count 2`. AWS Batch assigns the requested devices to each job. For the live operator smoke test, set `SCOPE_SMOKE_GPU_TYPE` and `SCOPE_SMOKE_GPU_COUNT` to match your test deployment.
