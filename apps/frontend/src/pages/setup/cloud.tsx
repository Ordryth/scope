import Link from 'next/link';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { CopyCode } from '../../components/copy-code';
import { guideOrder, privateInput, providerCommands, type PairedProvider } from '../../features/provider-commands';
import { base } from '../../lib/api';
import { guides } from '../../lib/connections';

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

const publishBash = [
  'launcher=$(terraform -chdir=deploy/terraform output -raw ecr_repository_url)',
  'config=$(terraform -chdir=deploy/terraform output -json aws_executor)',
  'model=$(jq -er .repository <<< "$config")',
  'region=$(jq -er .region <<< "$config")',
  'registry=$(jq -er .registry <<< "$config")',
  'aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry"',
  'docker buildx build --platform linux/amd64 --provenance=false --push -t "${launcher}:phase8-spot-v1" -t "${launcher}:gpu-catalog-v1" apps/worker/gpu',
  'docker buildx build --platform linux/amd64 --provenance=false --push -t "${model}:gpu-smoke-v1" apps/worker/smoke/gpu',
  'digest=$(aws ecr describe-images --region "$region" --repository-name "${model#*/}" --image-ids imageTag=gpu-smoke-v1 --query "imageDetails[0].imageDigest" --output text)',
  '[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] && echo "${model}@${digest}"',
].join('\n');

function AwsSteps({ windows }: { windows: boolean }) {
  return (
    <section>
      <h2>Amazon Web Services</h2>
      <p>Use Terraform 1.11 or newer (1.x), Docker Buildx and AWS CLI v2. The Bash image commands also use jq. Select the AWS account that will pay for the run. The dev profile includes an on-demand g5.xlarge with one A10G. NAT, public IPv4 and storage can incur charges while GPUs are idle.</p>
      <h3>Sign in to AWS</h3>
      <p>Use your existing AWS credentials, or configure an IAM Identity Center profile once using your organization’s start URL and SSO region. Enter the profile name you selected below.</p>
      <CopyCode label="Copy AWS sign-in commands" code={'aws configure sso\n' + (windows ? "$env:AWS_PROFILE = 'YOUR_PROFILE'" : "export AWS_PROFILE='YOUR_PROFILE'") + '\naws sso login --profile ' + (windows ? '"$env:AWS_PROFILE"' : '"$AWS_PROFILE"') + '\naws sts get-caller-identity'} />
      <h3>1. Create the regional stack</h3>
      <p>Run from the extracted folder. Review the plan before applying. For an existing stack, update its source and use its existing Terraform state and settings.</p>
      <CopyCode label="Copy stack commands" code={'aws sts get-caller-identity\nterraform -chdir=deploy/terraform init\n' + plan} />
      <h3>2. Publish the launcher and the CUDA example</h3>
      <p>These tags match a new dev stack. For an existing stack, publish changed images under new tags, then set worker_image_tag and additional_gpu_worker_tag to the new launcher tag before applying. Save the full repository and digest printed by the last command.</p>
      <CopyCode label="Copy image commands" code={windows ? publish : publishBash} />
      <h3>3. Approve the example for your workspace</h3>
      <p>Open <Link className="link" href="/settings/cloud-connections">Cloud connections</Link> and choose AWS to see the trusted principal and workspace external ID. In deploy/terraform/customer.auto.tfvars, fill in the values below. If you already have customer_trust configured, extend its approved list and preserve existing entries.</p>
      <CopyCode label="Copy trust configuration" code={'customer_trust = {\n  principal       = "WORKSPACE_PRINCIPAL_ARN"\n  external_id     = "WORKSPACE_EXTERNAL_ID"\n  trusted_images  = ["MODEL_REPOSITORY@sha256:DIGEST"]\n  first_job_image = "MODEL_REPOSITORY@sha256:DIGEST"\n}'} />
      <p>Apply the updated plan, then paste the role ARN and its region into the AWS connection form. Choose <strong>Test connection</strong>.</p>
      <CopyCode label="Copy runner role commands" code={plan + '\nterraform -chdir=deploy/terraform output -raw customer_runner_role'} />
      <p>In <Link className="link" href="/setup/first-job">Run your first GPU job</Link>, choose the verified account and select <strong>Prepare example and estimate</strong> to register the approved CUDA example. You can then estimate and run the deployment from the terminal below.</p>
      <h3>Troubleshooting</h3>
      <p>For a failed connection test, verify the role is under /scope-customer/, its trust enforces the external ID, and /scope/runner/config exists in the same region. For a rejected estimate, check the exact approved image digest and regional on-demand G-instance vCPU quota. A g5.xlarge requires four vCPUs. For a queued job, check the Batch queue and regional capacity. To download a completed result, open the job and choose Download result.</p>
    </section>
  );
}

function PairedSteps({ provider, windows }: { provider: PairedProvider; windows: boolean }) {
  const guide = providerCommands(windows)[provider];
  const scope = windows ? 'scope.cmd' : 'scope';
  const pnpm = windows ? 'pnpm.cmd' : 'pnpm';
  return <>
    <section>
      <h2>{guides[provider].name}</h2>
      <p>{guide.prerequisites} <a className="link" href={guide.docs[1]}>{guide.docs[0]}</a></p>
      {guide.steps.map((step, index) => <div key={step.title}>
        <h3>{index + 1}. {step.title}</h3>
        <p>{step.text}</p>
        <CopyCode label={'Copy commands · ' + step.title} code={step.code} />
      </div>)}
    </section>
    <section id="pairing">
      <h2>Pair your {guides[provider].name} runner</h2>
      {provider === 'gcp' && <p>On a Compute Engine runner VM, attach the dedicated runner service account with the Cloud Platform scope. The runner uses Application Default Credentials. Enable the IAM Service Account Credentials API and grant the runner account permission to sign blobs as itself for Cloud Storage URLs.</p>}
      <ol>
        <li>Open <Link className="link" href="/settings/cloud-connections">Cloud connections</Link> as a workspace admin, choose {guides[provider].name}, enter a name and the compute region, and select <strong>Add connection</strong>.</li>
        <li>Download <code>pairing.json</code>, <code>runner.json</code> and the runner archive. Extract the archive and put both JSON files beside its package.json on the runner host. Keep the pairing file private.</li>
        <li>{guide.config} Keep <code>spot</code> false. Set <code>vram</code> to GB per GPU and <code>hourlyMicros</code> to your USD hourly rate per GPU multiplied by 1,000,000.</li>
      </ol>
      <h3>Approve a model image</h3>
      <p>Use a registry your GPU nodes can pull from. In a model project with a Dockerfile, sign in to its registry with Docker. Run <code>{scope} init</code> once if you need a scope.yaml. Replace the example repository, GPU and card count with yours.</p>
      <CopyCode label="Copy deployment command" code={`${scope} deploy --repository docker.io/YOUR_NAMESPACE/my-model --gpu ${guide.gpu} --gpu-count ${guide.cards}`} />
      <p>Set <code>pool.registries</code> to the registry hosts you use. Add the exact repository@sha256 digest printed by deploy to <code>trustedImages</code> in runner.json. Replace every remaining placeholder.</p>
      <details><summary>Use the included CUDA example</summary>
        <p>From the extracted runner folder, replace YOUR_NAMESPACE with your Docker Hub namespace and publish the test image.</p>
        <CopyCode label="Copy CUDA image build" code="docker buildx build --platform linux/amd64 --push -t docker.io/YOUR_NAMESPACE/scope-smoke:v1 apps/worker/smoke/gpu" />
        <p>Set <code>firstJobImage</code> to <code>docker.io/YOUR_NAMESPACE/scope-smoke@sha256:…</code> using the published manifest digest. Include the same reference in <code>trustedImages</code> and make sure the node can pull it. After verification, open <Link className="link" href="/setup/first-job">Run your first GPU job</Link>.</p>
      </details>
      <h3>Verify and start the runner</h3>
      <p>Install Node.js 22 and pnpm 8.15.9 and provision a separate persistent PostgreSQL 15 database per runner. Run these commands from the extracted folder on the host with your provider credentials. The check reads provider inventory and checks output URL signing.</p>
      <CopyCode label="Copy runner check" code={pnpm + ' install --frozen-lockfile\n' + pnpm + ' -r --filter @scope/api... run build\nnode apps/api/dist/provider-runner.js --check pairing.json runner.json'} />
      <p>After the check succeeds, enter your database connection URL at the private prompt. Keep the polling process running and reuse the same database after a restart.</p>
      <CopyCode label="Copy runner startup" code={privateInput(windows, 'DATABASE_URL', 'Runner PostgreSQL URL') + '\n' + pnpm + ' --filter @scope/db migrate\nnode apps/api/dist/provider-runner.js pairing.json runner.json'} />
      <p>In Cloud connections, choose <strong>Test connection</strong> and look for <strong>Verified</strong>. Use a second terminal for the job commands.</p>
      <details><summary>Troubleshoot this connection</summary><p>{guide.troubleshoot} If SCOPE shows Pending, check the runner log and outbound HTTPS access.</p></details>
    </section>
  </>;
}

function subscribeToHash(update: () => void) {
  window.addEventListener('hashchange', update);
  return () => window.removeEventListener('hashchange', update);
}

export default function CloudGuide() {
  const hash = useSyncExternalStore(subscribeToHash, () => window.location.hash.slice(1), () => 'aws');
  const provider = hash === 'pairing' ? undefined : guideOrder.find(id => id === hash) ?? 'aws';
  const [windows, setWindows] = useState(true);
  useEffect(() => { setWindows(new URLSearchParams(window.location.search).get('shell') !== 'bash'); }, []);
  const scope = windows ? 'scope.cmd' : 'scope';
  return <article className="cli-guide">
    <header><h1>Connect your GPU account</h1><p>Choose the cloud that will run and bill your jobs. Follow its commands in order, then verify the connection in your workspace.</p></header>
    <nav className="provider-guide-nav" aria-label="Provider setup guides">
      {guideOrder.map(id => <a key={id} id={id} href={'#' + id} aria-current={provider === id ? 'location' : undefined}>{id === 'aws' ? 'AWS' : guides[id].name}</a>)}
    </nav>
    <div className="cli-platform" role="group" aria-label="Command shell">
      <button type="button" aria-pressed={windows} onClick={() => setWindows(true)}>Windows (PowerShell)</button>
      <button type="button" aria-pressed={!windows} onClick={() => setWindows(false)}>macOS / Linux (Bash)</button>
    </div>
    <p><Link className="link" href="/setup/cli">Install the SCOPE CLI and sign in</Link> on your laptop. Your provider credentials stay with the provider tools on your runner host. Replace example values before running commands.</p>
    {provider === 'aws' && <section>
      <h2>Get the AWS stack</h2><p>Download and extract the runner archive into an empty folder. Open your terminal there to use the included Terraform stack, launcher and CUDA example.</p>
      <a className="button" href={base + '/runner/source.tar.gz'} download>Download runner and AWS stack</a>
    </section>}
    {provider === 'aws' ? <AwsSteps windows={windows} /> : provider
      ? <PairedSteps provider={provider} windows={windows} />
      : <p id="pairing">Choose your provider above for its pairing files and runner commands.</p>}
    {provider && <section>
      <h2>Estimate and run on {guides[provider].name}</h2>
      <p>Copy the ID of your verified {guides[provider].name} connection and the deployment name from these lists. Replace CONNECTION_ID and MODEL in the following commands.</p>
      <CopyCode label="Copy workspace lookup" code={scope + ' connections\n' + scope + ' deployments list'} />
      <CopyCode label="Copy cost estimate" code={scope + ' estimate MODEL --connection CONNECTION_ID'} />
      {provider === 'azure' && <>
        <h3>Allocate one GPU node</h3>
        <p>After reviewing the estimate, use your signed-in Azure Batch terminal to resize the pool. Azure bills for allocated nodes, including idle time. Wait for the node state to show idle.</p>
        <CopyCode label="Copy Azure scale-up" code={'az batch pool resize --pool-id scope-t4 --target-dedicated-nodes 1\naz batch node list --pool-id scope-t4 --query "[].state" --output table'} />
      </>}
      <p>Submitting starts a GPU job in your cloud account. Your provider bills that account directly. Use the returned job ID to check the status, output and estimated compute cost.</p>
      <CopyCode label="Copy job submission" code={scope + ' run MODEL --connection CONNECTION_ID --no-spot --wait'} />
      <CopyCode label="Copy job details" code={scope + ' jobs get JOB_ID'} />
      {provider === 'azure' && <>
        <p>When all jobs have finished, release the idle GPU node.</p>
        <CopyCode label="Copy Azure scale-down" code="az batch pool resize --pool-id scope-t4 --target-dedicated-nodes 0" />
      </>}
    </section>}
  </article>;
}
