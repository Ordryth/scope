import Link from 'next/link';
import { CopyCode } from '../../components/copy-code';
import { base } from '../../lib/api';

const paired = [
  {
    id: 'gcp', name: 'Google Cloud',
    prepare: 'Enable Batch, Compute Engine and Cloud Storage. Give the runner application default credentials for Batch job creation, reads and deletion, zonal inventory, use of the VM service account and signing GCS URLs. Give the VM pull access to the model registry.',
    configure: 'Set the project, region, machine type, VM service account, GCS bucket and Batch boot image. The Linux image needs NVIDIA drivers, NVIDIA Container Toolkit, Docker and Python 3.',
    troubleshoot: 'If Batch queues the job, check GPU quota and capacity in the selected zone. For upload errors, check bucket access and URL-signing permissions.',
  },
  {
    id: 'azure', name: 'Microsoft Azure',
    prepare: 'Create a dedicated Linux GPU Batch pool with one task slot per node, Docker, the NVIDIA runtime, Python 3 and registry access. Configure Azure Identity credentials on the runner. Grant Batch job/task management, pool/node reads, Blob access and permission to generate user-delegation SAS URLs.',
    configure: 'Set the Batch account endpoint, pool name, VM size, region, storage account and output container.',
    troubleshoot: 'If the connection stays pending, check the pool has a usable GPU node and the identity can read it. For missing output, check the storage identity can generate a user-delegation SAS.',
  },
  {
    id: 'coreweave', name: 'CoreWeave',
    prepare: 'Install kubectl on the runner. Give its context access to Jobs and Pods in a dedicated namespace and read access to nodes. Configure scoped AWS credentials and an S3 output bucket. Use cluster policies to isolate model pods from service account credentials and metadata.',
    configure: 'Set the context, namespace, GPU node selector, S3 region and bucket. Configure registry pull access and a trusted uploader image with sh, tar and curl.',
    troubleshoot: 'If a job stays pending, inspect Kubernetes scheduling events for a GPU selector, capacity or image-pull mismatch.',
  },
  {
    id: 'lambda', name: 'Lambda',
    prepare: 'Set LAMBDA_API_KEY on the runner and register the SSH key with Lambda. Configure scoped AWS credentials for the S3 output bucket. The instance image needs cloud-init, Python 3, Docker, the NVIDIA runtime and registry pull access.',
    configure: 'Set the instance type, offered region, registered SSH key name, bucket and S3 region.',
    troubleshoot: 'If verification fails, check that Lambda offers that instance type in the configured region and the account has capacity. After a runner outage, check the provider console for remaining instances.',
  },
] as const;
const plan = 'terraform -chdir=deploy/terraform plan "-var-file=environments/dev.tfvars" "-out=dev.tfplan"\nterraform -chdir=deploy/terraform apply dev.tfplan';
const publish = [
  '$launcher = terraform -chdir=deploy/terraform output -raw ecr_repository_url',
  '$config = terraform -chdir=deploy/terraform output -json aws_executor | ConvertFrom-Json',
  '$model = $config.repository',
  'aws ecr get-login-password --region $config.region | docker login --username AWS --password-stdin $config.registry',
  'docker buildx build --platform linux/amd64 --provenance=false --push -t "${launcher}:phase8-spot-v1" -t "${launcher}:gpu-catalog-v1" apps/worker/gpu',
  'docker buildx build --platform linux/amd64 --provenance=false --push -t "${model}:gpu-smoke-v1" apps/worker/smoke/gpu',
  '$digest = aws ecr describe-images --region $config.region --repository-name ($model.Split("/",2)[1]) --image-ids imageTag=gpu-smoke-v1 --query "imageDetails[0].imageDigest" --output text',
  'if ($LASTEXITCODE -ne 0 -or $digest -notmatch "^sha256:[a-f0-9]{64}$") { throw "Missing ECR manifest digest" }',
  '"${model}@${digest}"',
].join('\n');

export default function CloudGuide() {
  return <article className="cli-guide">
    <header><h1>Connect your GPU account</h1><p>Your provider bills your cloud account. Choose the guide for the account that will run your containers.</p></header>
    <nav className="provider-guide-nav" aria-label="Provider setup guides">
      <a className="link" href="#aws">AWS</a>
      {paired.map(p => <a className="link" key={p.id} href={'#' + p.id}>{p.name}</a>)}
    </nav>
    <section>
      <h2>Get the runner files</h2>
      <p>Extract the archive to an empty folder and open a terminal there. It includes the customer Terraform stack, CUDA example, provider runner source, sample pools and RUNNER.md.</p>
      <a className="button" href={base + '/runner/source.tar.gz'} download>Download runner and AWS stack</a>
    </section>
    <section id="aws">
      <h2>Amazon Web Services</h2>
      <p>Use Terraform 1.11 or newer (1.x), Docker Buildx, PowerShell and a current AWS CLI v2. Select the AWS account that will pay for the run. The dev profile includes an on-demand g5.xlarge with one A10G. NAT, public IPv4 and storage can incur charges while GPUs are idle.</p>
      <h3>1. Create the regional stack</h3>
      <p>Run from the extracted folder. Review the plan before applying. For an existing stack, update its source and use its existing Terraform state and settings.</p>
      <CopyCode label="Copy stack commands" code={'aws sts get-caller-identity\nterraform -chdir=deploy/terraform init\n' + plan} />
      <h3>2. Publish the launcher and the CUDA example</h3>
      <p>These tags match a new dev stack. For an existing stack, publish changed images under new tags, then set worker_image_tag and additional_gpu_worker_tag to the new launcher tag before applying. Save the full repository and digest printed by the last command.</p>
      <CopyCode label="Copy image commands" code={publish} />
      <h3>3. Approve the example for your workspace</h3>
      <p>Open <Link className="link" href="/settings/cloud-connections">Cloud connections</Link> and choose AWS to see the trusted principal and workspace external ID. In deploy/terraform/customer.auto.tfvars, fill in the values below. If you already have customer_trust configured, extend its approved list and preserve existing entries.</p>
      <CopyCode label="Copy trust configuration" code={'customer_trust = {\n  principal       = "WORKSPACE_PRINCIPAL_ARN"\n  external_id     = "WORKSPACE_EXTERNAL_ID"\n  trusted_images  = ["MODEL_REPOSITORY@sha256:DIGEST"]\n  first_job_image = "MODEL_REPOSITORY@sha256:DIGEST"\n}'} />
      <p>Apply the updated plan, then paste the role ARN and its region into the AWS connection form. Choose <strong>Test connection</strong>.</p>
      <CopyCode label="Copy runner role commands" code={plan + '\nterraform -chdir=deploy/terraform output -raw customer_runner_role'} />
      <p><Link className="link" href="/setup/first-job">Run your first GPU job</Link> opens the CUDA example with an account-specific estimate.</p>
      <h3>Troubleshooting</h3>
      <p>For a failed connection test, verify the role is under /scope-customer/, its trust enforces the external ID, and /scope/runner/config exists in the same region. For a rejected estimate, check the exact approved image digest and regional on-demand G-instance vCPU quota. A g5.xlarge requires four vCPUs. For a queued job, check the Batch queue and regional capacity. To download a completed result, open the job and choose Download result.</p>
    </section>
    {paired.map(p => <section id={p.id} key={p.id}>
      <h2>{p.name}</h2>
      <p>{p.prepare}</p><p>{p.configure}</p>
      <p><a className="link" href="#pairing">Pair and start the runner</a> with the configuration file from Cloud connections.</p>
      <h3>Troubleshooting</h3><p>{p.troubleshoot}</p>
    </section>)}
    <section id="pairing">
      <h2>Pair and start a provider runner</h2>
      <ol>
        <li>Open <Link className="link" href="/settings/cloud-connections">Cloud connections</Link>. Add your provider and region. Save the one-time pairing.json file privately on the runner host.</li>
        <li>Install Node 22 and pnpm 8.15.9. Provide a separate persistent PostgreSQL 15 database for this runner. Set DATABASE_URL in its environment.</li>
        <li>Download runner.json from the new connection. It includes an on-demand pool template for your provider and region. Replace the example pool settings with your actual resources, and list each approved model by registry digest in trustedImages. Set cards to the whole-node count, vram to GB per card, and hourlyMicros to USD per GPU-hour multiplied by one million.</li>
      </ol>
      <CopyCode label="Copy runner commands" code={'pnpm install --frozen-lockfile\npnpm -r --filter @scope/api... run build\nnode apps/api/dist/provider-runner.js --check /private/path/pairing.json runner.json\npnpm --filter @scope/db migrate\nnode apps/api/dist/provider-runner.js /private/path/pairing.json runner.json'} />
      <p>Replace the pairing file path before starting. The --check command verifies the provider pool and output URL signing without launching a GPU. Keep the process running under a supervisor and reuse its database after a restart. Test the connection, deploy an approved image with the matching GPU and card count, and select the connection to estimate and run it.</p>
      <p>If the runner is offline, check outbound HTTPS, provider credentials, database access and the last capacity check. Keep it online to reconcile jobs and refresh output links.</p>
      <Link className="link" href="/setup/cli">Install and connect the CLI</Link>
      <p>From the model project, use a repository your runner can pull from. Replace the repository, GPU, card count, model name and connection ID with your values. Approve the digest printed by deploy in trustedImages and restart the runner before estimating.</p>
      <CopyCode label="Copy paired GPU commands" code={'scope connections\nscope deploy --repository docker.io/YOUR_NAMESPACE/my-model --gpu l4 --gpu-count 1\nscope estimate my-model --connection CONNECTION_ID\nscope run my-model --connection CONNECTION_ID --no-spot --wait'} />
    </section>
  </article>;
}
