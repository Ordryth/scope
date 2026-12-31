import type { Provider } from '../lib/connections';

export const guideOrder = ['aws', 'gcp', 'azure', 'coreweave', 'lambda', 'runpod'] as const satisfies readonly Provider[];
export type PairedProvider = Exclude<Provider, 'aws'>;

type Step = { title: string; text: string; code: string };
type Guide = {
  prerequisites: string;
  docs: [string, string];
  steps: Step[];
  config: string;
  gpu: string;
  cards: number;
  troubleshoot: string;
};

export function privateInput(windows: boolean, name: string, prompt: string) {
  return windows
    ? `$env:${name} = [System.Net.NetworkCredential]::new('', (Read-Host '${prompt}' -AsSecureString)).Password`
    : `read -rs -p '${prompt}: ' ${name}\nprintf '\\n'\nexport ${name}`;
}

export function providerCommands(windows: boolean): Record<PairedProvider, Guide> {
  const ask = (name: string, prompt: string) => windows
    ? `$${name} = Read-Host '${prompt}'` : `read -r -p '${prompt}: ' ${name}`;
  const lines = (...commands: string[]) => commands.join('\n');
  const s3: Step = {
    title: 'Prepare output storage',
    text: 'Use AWS CLI v2 on the runner host with a profile that can read and write your output bucket. For IAM Identity Center, run aws configure sso once and aws sso login --profile YOUR_AWS_PROFILE before continuing. For a new bucket, choose a globally unique name. If you already have a bucket, skip the mb command. Use its actual region in runner.json.',
    code: lines(
      windows ? "$env:AWS_PROFILE = 'YOUR_AWS_PROFILE'" : "export AWS_PROFILE='YOUR_AWS_PROFILE'",
      'aws sts get-caller-identity',
      ask('bucket', 'Output bucket name'), ask('s3Region', 'AWS bucket region'),
      'aws s3 mb "s3://$bucket" --region "$s3Region"',
      'aws s3api head-bucket --bucket "$bucket" --region "$s3Region"',
    ),
  };
  return {
    azure: {
      prerequisites: 'Install Azure CLI. Choose a subscription and region with quota for your GPU. This example uses one T4 in Standard_NC4as_T4_v3. Reuse existing resources by entering their names and skipping their create commands.',
      docs: ['Azure Batch GPU pool requirements', 'https://learn.microsoft.com/en-us/azure/batch/batch-pool-compute-intensive-sizes'],
      steps: [
        {
          title: 'Sign in to the paying subscription',
          text: 'Copy the subscription ID from the list. Confirm the account name before creating resources.',
          code: lines('az login', 'az account list --output table', ask('subscription', 'Azure subscription ID'),
            'az account set --subscription "$subscription"', 'az account show --query name --output tsv'),
        }, {
          title: 'Create the Batch account and private output container',
          text: 'Run these steps in the same terminal. Use a region code such as eastus, a resource group such as scope-dev, and available lowercase alphanumeric names for the Batch and storage accounts.',
          code: lines(ask('region', 'Azure region'), ask('group', 'Resource group'), ask('batch', 'Batch account name'), ask('storage', 'Storage account name'),
            'az group create --name "$group" --location "$region" --output none',
            'az storage account create --name "$storage" --resource-group "$group" --location "$region" --sku Standard_LRS --allow-blob-public-access false --output none',
            'az storage container-rm create --name outputs --storage-account "$storage" --resource-group "$group" --public-access off --output none',
            'az batch account create --name "$batch" --resource-group "$group" --location "$region" --output none',
            'az batch account show --name "$batch" --resource-group "$group" --query accountEndpoint --output tsv'),
        }, {
          title: 'Create an empty GPU pool',
          text: 'Grant the runner identity Azure Batch Data Contributor on the Batch account and Storage Blob Data Contributor on the storage account. For local testing the runner can use your az login. Choose a Batch-compatible Linux VM image with NVIDIA drivers, NVIDIA Container Toolkit, Docker, Python 3 and model registry access. The node agent must match its OS.',
          code: lines('az batch account login --name "$batch" --resource-group "$group"',
            ask('image', 'GPU-ready image URN or Compute Gallery image ID'), ask('agent', 'Matching Batch node agent SKU'),
            'az batch pool create --id scope-t4 --vm-size Standard_NC4as_T4_v3 --image "$image" --node-agent-sku-id "$agent" --target-dedicated-nodes 0 --task-slots-per-node 1',
            'az batch pool show --pool-id scope-t4 --query vmSize --output tsv'),
        },
      ],
      config: 'Set pool.endpoint to the printed Batch endpoint including https://, pool.pool to scope-t4, pool.storageAccount to your storage account, and pool.bucket to outputs. Match the region and VM size. For this pool use t4, 1 card and 16 GB per card.',
      gpu: 't4', cards: 1,
      troubleshoot: 'A 403 reading the pool or signing Blob URLs usually means the runner identity is missing a role assignment. If a job waits, check the dedicated node count, node state and GPU quota for the VM family in this region.',
    },
    gcp: {
      prerequisites: 'Install the Google Cloud CLI. Use a billing-enabled project with GPU quota, a usable default network for Batch, and a Batch-compatible Linux GPU boot image with Docker, NVIDIA drivers and runtime, Python 3 and registry pull access. This example uses a g2-standard-4 with one L4.',
      docs: ['Google Cloud Batch setup', 'https://cloud.google.com/batch/docs/get-started'],
      steps: [
        {
          title: 'Select the project and enable Batch',
          text: 'Enter the project ID from the Google Cloud console. Choose a region where your machine type is offered. Batch allocates the VM when a job runs.',
          code: lines('gcloud auth login', 'gcloud projects list', ask('project', 'Google Cloud project ID'), ask('region', 'Batch region, for example us-central1'),
            'gcloud config set project "$project"',
            'gcloud services enable batch.googleapis.com compute.googleapis.com storage.googleapis.com iam.googleapis.com iamcredentials.googleapis.com logging.googleapis.com',
            'gcloud compute machine-types list --filter="name=g2-standard-4" --format="table(name,zone)"'),
        }, {
          title: 'Create the output bucket and service accounts',
          text: 'Choose a globally unique bucket name. Use scope-runner for the process that submits work and signs URLs, and scope-batch-vm for the job VM. Skip creation for resources you already own.',
          code: lines(ask('bucket', 'GCS output bucket name'), 'gcloud storage buckets create "gs://$bucket" --location="$region" --uniform-bucket-level-access',
            'gcloud iam service-accounts create scope-runner', 'gcloud iam service-accounts create scope-batch-vm',
            windows ? '$runner = "scope-runner@${project}.iam.gserviceaccount.com"' : 'runner="scope-runner@${project}.iam.gserviceaccount.com"',
            windows ? '$vm = "scope-batch-vm@${project}.iam.gserviceaccount.com"' : 'vm="scope-batch-vm@${project}.iam.gserviceaccount.com"'),
        }, {
          title: 'Authorize the runner and sign in locally',
          text: 'Run these commands as a project and service-account administrator. Enter the Google account you used for gcloud auth login. Grant the VM image and model registry read access if they are private. Run the final login on the runner host.',
          code: lines(ask('email', 'Your Google account email'),
            'gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$runner" --role=roles/batch.jobsEditor',
            'gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$runner" --role=roles/compute.viewer',
            'gcloud iam service-accounts add-iam-policy-binding "$vm" --member="serviceAccount:$runner" --role=roles/iam.serviceAccountUser',
            'gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$vm" --role=roles/batch.agentReporter',
            'gcloud projects add-iam-policy-binding "$project" --member="serviceAccount:$vm" --role=roles/logging.logWriter',
            'gcloud storage buckets add-iam-policy-binding "gs://$bucket" --member="serviceAccount:$runner" --role=roles/storage.objectUser',
            'gcloud iam service-accounts add-iam-policy-binding "$runner" --member="user:$email" --role=roles/iam.serviceAccountTokenCreator',
            'gcloud auth application-default login --impersonate-service-account="$runner"'),
        },
      ],
      config: 'Set pool.project, pool.region, pool.serviceAccount (the scope-batch-vm email), pool.bucket and pool.bootImage (projects/PROJECT/global/images/IMAGE). Match pool.instanceType, GPU and card count to your image and quota.',
      gpu: 'l4', cards: 1,
      troubleshoot: 'If output URL signing fails, check impersonation, signBlob permission and the bucket role. If a job queues, inspect Batch job events, zonal capacity and GPU quota.',
    },
    coreweave: {
      prerequisites: 'Use a CoreWeave Kubernetes Service cluster with a GPU node pool in your region. Your cluster administrator supplies the kubeconfig and applies isolation policies for model pods. Install kubectl and AWS CLI v2 on the runner. The linked CoreWeave Terraform guide covers creating a node pool if you need one.',
      docs: ['Provision a CoreWeave node pool', 'https://docs.coreweave.com/platform/reference-architecture/2-add-storage-and-workloads'],
      steps: [
        {
          title: 'Connect kubectl to your cluster',
          text: 'Download a kubeconfig for the intended cluster from the CoreWeave console and keep it private. Choose the context from the printed list. Use a label on the GPU nodes as your runner selector.',
          code: lines(windows ? "$env:KUBECONFIG = Read-Host 'Full path to your CoreWeave kubeconfig'" : "read -r -p 'Path to your CoreWeave kubeconfig: ' KUBECONFIG\nexport KUBECONFIG",
            'kubectl config get-contexts', ask('context', 'CoreWeave context name'), 'kubectl --context "$context" cluster-info', 'kubectl --context "$context" get nodes --show-labels'),
        }, {
          title: 'Create the runner namespace and check access',
          text: 'Create the namespace as a cluster operator. Run the access checks as the runner identity. It needs to manage Jobs, read Pods in the namespace, and list nodes and Pods across namespaces to check free capacity.',
          code: lines('kubectl --context "$context" create namespace scope --dry-run=client -o yaml | kubectl --context "$context" apply -f -',
            'kubectl --context "$context" auth can-i create jobs.batch -n scope', 'kubectl --context "$context" auth can-i delete jobs.batch -n scope',
            'kubectl --context "$context" auth can-i list pods --all-namespaces', 'kubectl --context "$context" auth can-i list nodes'),
        }, s3,
      ],
      config: 'Set pool.context, pool.namespace (scope), pool.nodeSelector, pool.bucket and pool.s3Region. Supply a trusted uploaderImage with sh, tar and curl and an imagePullSecret if needed. Use the actual GPU type and whole-node card count. The sample pool has eight H100s.',
      gpu: 'h100', cards: 8,
      troubleshoot: 'Check Kubernetes scheduling events, selector labels, image pull access and free GPUs. CoreWeave can bill for provisioned nodes while idle. Adjust the underlying node pool according to your capacity agreement.',
    },
    runpod: {
      prerequisites:'A RunPod account with pod and catalog API access, an image with Python 3, and an S3 output bucket.',
      docs:['RunPod API','https://docs.runpod.io/api-reference-v2/overview'],
      steps:[{title:'Set the API key on your runner',text:'Use a private terminal on the runner host.',
        code:privateInput(windows,'RUNPOD_API_KEY','RunPod API key')},s3],
      config:'Choose a Secure Cloud data center and GPU ID. Set pool.modelCommand to the model executable and arguments, the S3 bucket and region, and the approved image digest. Set hourlyMicros to your maximum USD per GPU-hour multiplied by one million.',
      gpu:'a100-80gb',cards:1,troubleshoot:'Check Secure Cloud capacity and the current rate for this data center. Keep the runner online to collect outputs and release pods.',
    },
    lambda: {
      prerequisites: 'Use a Lambda Cloud account with on-demand GPU access, OpenSSH and AWS CLI v2. Create a Lambda Cloud API key in your Lambda account. Bash examples also use curl and jq. SCOPE launches an instance when you submit a job.',
      docs: ['Lambda Cloud API reference', 'https://docs.lambda.com/api/cloud'],
      steps: [
        {
          title: 'Check your Lambda GPU capacity',
          text: 'Enter the API key in the private terminal prompt on the runner host. Choose an instance type and a region listed under regions_with_capacity_available.',
          code: lines(privateInput(windows, 'LAMBDA_API_KEY', 'Lambda Cloud API key'),
            windows ? "$headers = @{ Authorization = 'Bearer ' + $env:LAMBDA_API_KEY }\n(Invoke-RestMethod 'https://cloud.lambda.ai/api/v1/instance-types' -Headers $headers).data | ConvertTo-Json -Depth 8"
              : 'curl -fsS -H "Authorization: Bearer $LAMBDA_API_KEY" https://cloud.lambda.ai/api/v1/instance-types | jq .data'),
        }, {
          title: 'Register an SSH public key',
          text: 'If a key is already registered with Lambda, reuse its name and skip this step. Otherwise run in a private directory and choose a new key filename. Only the .pub file goes to Lambda.',
          code: lines('ssh-keygen -t ed25519 -f scope-lambda', windows
            ? "$body = @{ name = 'scope-lambda'; public_key = (Get-Content -Raw ./scope-lambda.pub).Trim() } | ConvertTo-Json\nInvoke-RestMethod 'https://cloud.lambda.ai/api/v1/ssh-keys' -Method Post -Headers $headers -ContentType 'application/json' -Body $body"
            : 'jq -n --arg key "$(cat scope-lambda.pub)" \'{name:"scope-lambda",public_key:$key}\' | curl -fsS -H "Authorization: Bearer $LAMBDA_API_KEY" -H "Content-Type: application/json" --data-binary @- https://cloud.lambda.ai/api/v1/ssh-keys'),
        }, s3,
      ],
      config: 'Set pool.instanceType and pool.region from the capacity response, pool.sshKey to the registered name, and pool.bucket and pool.s3Region to your S3 settings. Use a GPU image with cloud-init, Python 3, Docker, NVIDIA runtime and registry pull access. Match GPU model and card count to the instance.',
      gpu: 'a100-40gb', cards: 1,
      troubleshoot: 'If verification reports no capacity, check the live region list for your instance type. Keep the runner online through job completion. After a runner outage, check Lambda for any remaining billable instances.',
    },
  };
}
