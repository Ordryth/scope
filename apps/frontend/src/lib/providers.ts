export const providerNames = ['aws', 'gcp', 'azure', 'coreweave', 'lambda', 'runpod'] as const;
export type Provider = (typeof providerNames)[number];
export type MarketplaceProvider = Provider | 'vast';

export const providerLabels = {
  aws: 'AWS', gcp: 'GCP', azure: 'Azure', coreweave: 'CoreWeave', lambda: 'Lambda', runpod: 'RunPod', vast: 'Vast.ai',
} satisfies Record<MarketplaceProvider, string>;
