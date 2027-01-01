import Link from 'next/link';
import { ArrowUpRight } from 'lucide-react';
import { useApi, type Identity } from '../../lib/api';
import { providerLabels, type MarketplaceProvider } from '../../lib/providers';
import styles from '../../styles/connected-marketplace.module.css';

const providerSetup = {
  runpod: { href: '/runpod', description: 'Use a Runpod API key to start Secure Cloud notebooks.' },
  aws: { href: '/connect/aws', description: 'Create a CloudFormation stack to start EC2 notebooks.' },
  lambda: { href: '/connect/lambda', description: 'Use a Lambda Cloud API key for live prices and regional capacity.' },
  gcp: { href: '/settings/cloud-connections?provider=gcp', description: 'Pair a Google Cloud runner to launch GPUs in your project.' },
  azure: { href: '/connect/azure', description: 'Use a Microsoft Entra service principal to check VM sizes for your subscription.' },
  coreweave: { href: '/connect/coreweave', description: 'Verify access to a Kubernetes namespace and compare GPU node prices.' },
  vast: { href: '/connect/vast', description: 'Use a Vast.ai API key to compare live on-demand GPU rental offers.' },
} satisfies Record<MarketplaceProvider, { href: string; description: string }>;

export default function ConnectProvidersPage({ me }: { me?: Identity }) {
  const canConnect = me?.user?.role === 'owner' || me?.user?.role === 'admin';
  const query = useApi<{ providers: MarketplaceProvider[]; directProviders: MarketplaceProvider[] }>('/marketplace/connections');
  return (
    <>
      <div className="page-head">
        <div><h1>Connect providers</h1><p>Set up a cloud account for GPU launches or price comparison.</p></div>
        <Link className="button" href="/marketplace">GPU marketplace</Link>
      </div>
      {query.isError && <p className="error" role="alert">{query.error.message}</p>}
      <div className={styles.providers}>
        {(Object.keys(providerSetup) as MarketplaceProvider[]).map(provider => {
          const config = providerSetup[provider];
          const connected = query.data?.directProviders.includes(provider);
          const runner = !connected && query.data?.providers.includes(provider);
          return <article className="panel" key={provider}>
            <h2>{providerLabels[provider]}</h2>
            <p>{config.description}</p>
            {connected && <p className={styles.lowest}>{provider === 'gcp' ? 'Price comparison connected' : 'Connected'}</p>}
            {runner && <p className={styles.lowest}>Runner connected</p>}
            {canConnect && <div>
              <Link className="button" href={config.href}>
                {provider === 'gcp' ? 'Set up Google Cloud runner' : (connected ? 'Manage ' : 'Connect ') + providerLabels[provider]} <ArrowUpRight size={14} />
              </Link>
              {provider === 'gcp' && <p><Link className="link" href="/connect/gcp">Google Cloud price comparison</Link></p>}
            </div>}
          </article>;
        })}
      </div>
      {canConnect && <p><Link className="link" href="/settings/cloud-connections">Manage provider runners</Link></p>}
    </>
  );
}
