import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiError, key, request } from './api';

// Use Zod's interpreter so browser validation works with script-src 'self'.
z.config({ jitless: true });

export const providerNames = ['aws', 'azure', 'gcp', 'coreweave', 'lambda', 'runpod'] as const;
export type Provider = (typeof providerNames)[number];
type Field = { key: string; label: string; placeholder: string; pattern?: string };
type Guide = { name: string; help: string; region: string; fields: Field[] };
const uuid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
export const guides: Record<Provider, Guide> = {
  aws: {
    name: 'Amazon Web Services',
    help: 'Use an IAM role that the workspace can assume. Configure its trust relationship with the principal and external ID supplied by your operator.',
    region: 'us-east-1',
    fields: [
      {
        key: 'roleArn',
        label: 'IAM role ARN',
        placeholder: 'arn:aws:iam::123456789012:role/scope-customer/scope-batch',
        pattern: 'arn:aws:iam::[0-9]{12}:role/scope-customer/[\\w+=,.@\\-]+',
      },
    ],
  },
  azure: {
    name: 'Microsoft Azure',
    help: 'Grant the workspace identity access to your Azure Batch GPU pool and output storage. Use your directory and subscription identifiers below.',
    region: 'eastus',
    fields: [
      { key: 'tenantId', label: 'Tenant ID', placeholder: 'Directory UUID', pattern: uuid },
      {
        key: 'subscriptionId',
        label: 'Subscription ID',
        placeholder: 'Subscription UUID',
        pattern: uuid,
      },
    ],
  },
  gcp: {
    name: 'Google Cloud',
    help: 'Authorize the workspace identity to submit Batch jobs in your project and use the execution service account.',
    region: 'us-central1',
    fields: [
      {
        key: 'projectId',
        label: 'Project ID',
        placeholder: 'my-compute-project',
        pattern: '[a-z][a-z0-9\\-]{4,28}[a-z0-9]',
      },
      {
        key: 'serviceAccount',
        label: 'Service account email',
        placeholder: 'batch@my-project.iam.gserviceaccount.com',
        pattern: '[^@ ]+@[^@ ]+\\.gserviceaccount\\.com',
      },
    ],
  },
  coreweave: {
    name: 'CoreWeave',
    help: 'Ask your operator to register a cluster connection on the API server. Enter its reference and the namespace where your jobs may run.',
    region: 'US-EAST-04A',
    fields: [
      { key: 'clusterRef', label: 'Registered cluster reference', placeholder: 'gpu-cluster' },
      { key: 'namespace', label: 'Kubernetes namespace', placeholder: 'compute' },
    ],
  },
  runpod: {
    name: 'RunPod', region: 'US-KS-2', fields: [],
    help: 'Pair a RunPod runner with your data center. Set its API key privately on the runner host.',
  },
  lambda: {
    name: 'Lambda',
    help: 'Have your operator register the Lambda Cloud API credential in the server secret store. Enter the reference assigned to it.',
    region: 'us-west-1',
    fields: [
      {
        key: 'credentialRef',
        label: 'Registered credential reference',
        placeholder: 'lambda-production',
      },
      { key: 'sshKeyName', label: 'Registered SSH key name', placeholder: 'gpu-workers' },
    ],
  },
};
export const connectionSchema = z.object({
  id: z.string().min(1),
  provider: z.enum(providerNames),
  name: z.string(),
  account: z.string(),
  region: z.string(),
  status: z.enum(['pending', 'verified', 'failed']),
  testedAt: z.string().nullable().optional(),
});
export type Connection = z.infer<typeof connectionSchema>;
const catalog = z.object({
  connections: z.array(connectionSchema),
  canRouteJobs: z.boolean(),
  requiresConnection: z.boolean().optional(),
  canEstimateConnections: z.boolean().optional(),
  supportedProviders: z.array(z.enum(providerNames)).optional(),
  setup: z
    .partialRecord(z.enum(providerNames), z.object({ instructions: z.string().min(1) }))
    .optional(),
});
export const connectionsPath = '/cloud-connections';
export function useConnections(enabled = true) {
  return useQuery({
    queryKey: [connectionsPath],
    enabled,
    queryFn: async ({ signal }) => {
      try {
        return {
          available: true as const,
          ...catalog.parse(await request(connectionsPath, 'GET', undefined, key(), signal)),
        };
      } catch (err) {
        if (err instanceof ApiError && [404, 501].includes(err.status))
          return {
            available: false as const,
            connections: [],
            canRouteJobs: false,
            requiresConnection: false,
            canEstimateConnections: false,
            supportedProviders: providerNames,
            setup: undefined,
          };
        throw err;
      }
    },
  });
}
export function routeOptions(id: string, connections: Connection[], allowed: boolean) {
  if (!id) return {};
  if (!allowed || !connections.some((c) => c.id === id && c.status === 'verified'))
    throw Error('Select an available, verified cloud account.');
  return { connectionId: id };
}
