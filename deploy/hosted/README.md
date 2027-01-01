# AWS hosted workspaces

The hosted console uses a regional API Gateway HTTPS endpoint, Cognito email sign-up, a private load balancer, and two ECS Fargate tasks running the API, dashboard, and webhook dispatcher. PostgreSQL and Redis live in private subnets. The hosted stack has its own Terraform state and database. Existing operator-managed installations can continue using API keys.

## Deploy the control plane

1. Use two private subnets with outbound internet access, and an SNS topic with a confirmed operator subscription. The networking and alert outputs from the runner Terraform can be reused.
2. From the SCOPE root, build the backend with `docker build -f deploy/dashboard-api/Dockerfile -t "$API_IMAGE" .` and the dashboard with `docker build -f apps/frontend/Dockerfile --build-arg NEXT_PUBLIC_AUTH_MODE=session -t "$DASHBOARD_IMAGE" .`. When building a release for a public hostname, also pass `--build-arg NEXT_PUBLIC_SITE_URL=https://scope.example.com` with the actual primary origin. Push the two Linux amd64 images to ECR. Use their immutable repository digests in the release file.
3. Create a private, versioned S3 state bucket. From `deploy/hosted`, initialize the backend and configure an installation-specific `release.auto.tfvars.json`:

```sh
terraform init -backend-config="bucket=$STATE_BUCKET" -backend-config="key=control-plane/terraform.tfstate" -backend-config="region=us-east-1" -backend-config="use_lockfile=true"
```

```json
{
  "region": "us-east-1",
  "vpc": "vpc-...",
  "private_subnets": ["subnet-...", "subnet-..."],
  "alerts_topic": "arn:aws:sns:us-east-1:ACCOUNT:scope-alerts",
  "images": {
    "api": "ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/scope-hosted/api@sha256:DIGEST",
    "dashboard": "ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/scope-hosted/dashboard@sha256:DIGEST"
  }
}
```

4. Run `terraform plan -out=release.tfplan`, review it, and `terraform apply release.tfplan`. Open `terraform output -raw dashboard_url`, choose Sign in, and create and verify an account through Cognito. Each new identity gets its own workspace. The API issues an eight-hour HttpOnly cookie. Origin checks protect session mutations, and the API stores session digests. CLI clients continue to use scoped API keys.

For Google Cloud prices, enable the Cloud Billing API in the Google Cloud project and restrict a Google API key to that API. Store the key in Secrets Manager in the hosted AWS region. In the release tfvars, set `gcp_billing_secret` to an object containing `arn`. Include `json_key` if the value is in a JSON field and `kms_key_arn` for a customer-managed encryption key. ECS injects the value into the API container at startup. After rollout, check `/v1/providers` for GCP feed status and `/v1/pricing` for regional offers. After changing the secret value, start a new ECS deployment to load it.

## Release access

For GPU Desktop releases, drain legacy sessions before running migration 0018. Configure the hosted `desktop` Terraform variable and deploy compatible worker and template images. [Desktop control plane setup](../desktop/README.md#control-plane-setup)

Configure an AWS CLI profile for your IAM Identity Center release permission set with `aws configure sso --profile scope-release`. Start each release with `aws sso login --profile scope-release`. Set `AWS_PROFILE` for the ECR and Terraform commands above with `export AWS_PROFILE=scope-release` in a POSIX shell or `$env:AWS_PROFILE = 'scope-release'` in PowerShell. Verify the account and assumed role with `aws sts get-caller-identity` before applying a plan.

For image releases, scope ECR pushes to the API and dashboard repositories, ECS registration and service updates to the hosted stack, and role passing to the two task roles for ECS. Terraform also needs refresh reads and access to its private state and lock. Grant infrastructure administration through a separate permission set. Terraform retains previous ECS task definitions for rollback. An infrastructure administrator can deregister unused revisions after checking running services and rollback targets.

The private hosted stack applies shared API Gateway throttles to sign-in, callback and runner downloads. API Gateway overwrites `x-scope-client-ip` with the connection source IP. The API uses this address for per-client counters shared across replicas in Redis. Enable `SCOPE_TRUST_GATEWAY_CLIENT_IP` only behind an ingress that overwrites this header on every request and prevents direct access to the API. Self-hosted instances use the socket peer address by default.

## Use a custom dashboard domain

1. Request a public ACM certificate for the hostname in the API Gateway region. Add ACM's validation CNAME at your authoritative DNS provider and keep it for certificate renewal. In Cloudflare, choose **DNS only**. Wait for ACM to report `ISSUED`.
2. Add `"dashboard_domain": {"name": "scope.example.com", "certificate_arn": "<issued ACM ARN>", "primary": false}` to the release tfvars. Plan and apply. This maps the hostname to the existing HTTP API and registers its Cognito callback.
3. Create a DNS-only CNAME for the dashboard hostname pointing to `terraform output -raw dashboard_dns_target`. Verify HTTPS on `/gpus` and JSON on `/v1/providers` using the new hostname.
4. Set `primary` to `true`, plan and apply. Open `/login` on the new domain and verify that Cognito returns you there. Users sign in once on the new hostname. Dashboard bookmarks on the original AWS address receive a permanent redirect to the new domain. The login endpoint uses a temporary redirect, and existing API clients and job callbacks can still use the original API endpoint.

To offer a second hostname, set `dashboard_alias` with its `name` and issued regional `certificate_arn` alongside a primary `dashboard_domain`. Create a DNS-only CNAME for the alias pointing to `terraform output -raw dashboard_alias_dns_target`. Page requests redirect to the canonical HTTPS origin with their path and query intact.

The hosted service runs two Fargate tasks. Set `alert_email` to subscribe an operator to the outage alarm and confirm the AWS email to activate delivery.

## Connect a customer AWS account

1. In the workspace open **Settings → Cloud connections → Amazon Web Services**. Copy the hosted IAM principal and the workspace external ID from the instructions.
2. In the paying AWS account deploy the existing GPU runner stack following [the runner deployment guide](../terraform/README.md). Publish its launcher and approved model image. Use a dedicated runner for each trust boundary. Add this variable to the runner environment's tfvars and apply it there:

```hcl
customer_trust = {
  principal      = "arn:aws:iam::HOST_ACCOUNT:role/scope-hosted-web-api"
  external_id    = "scope-WORKSPACE_UUID"
  trusted_images = ["ACCOUNT.dkr.ecr.us-east-1.amazonaws.com/scope-dev/models@sha256:DIGEST"]
}
```

3. Enter `terraform output -raw customer_runner_role` and the runner region in the dashboard. Test the connection. SCOPE checks that an incorrect external ID is denied, assumes the role with the workspace ID, checks the account identity and validates the queues, definitions and dispatch workflow in the account's regional `/scope/runner/config` parameter.
4. Create a deployment using an approved image digest. Select the verified billing account, inspect the quote, and submit. SCOPE checks the account's EC2 GPU vCPU quota for that instance family and purchase type. The quota is a ceiling and does not guarantee available capacity. A confirmed quota failure is returned before creating the job.
5. Job dispatch, polling, cancellation, CloudWatch logs and signed S3 downloads use the connection bound to the job. Disconnecting prevents new submissions. Retain the role while active jobs finish and while access to previous outputs is needed.

## Operations and billing

The API and webhook service migrate the database under a PostgreSQL advisory lock on startup. ECS replaces crashed tasks. Set the release's image digests back to a compatible prior build for application rollback. RDS retains automated backups for seven days and has deletion protection. Redis has TLS, private security-group access, automatic failover and seven-day snapshots. Monitor the unhealthy-target alarm and application logs at `/scope/scope-hosted-web`. Restore a backup into a separate database before using it for recovery.

New hosted workspaces must use a verified customer connection. Admission defaults to two active jobs and USD 100 per workspace per UTC month. At submission, the server counts projected provider costs, including retries, against the workspace spending limit. Completion and usage records share one transaction. SCOPE does not collect payment. Limits are configurable via `SCOPE_WORKSPACE_ACTIVE_JOBS` and `SCOPE_WORKSPACE_MONTHLY_USD` in the API environment. These limits apply to SCOPE-metered execution. AWS bills the owner of each account directly and can also charge for storage, NAT, idle nodes and networking. The host pays for its continuously running control-plane resources.
