import Link from 'next/link';
import { useRouter } from 'next/router';
import { useState, type FormEvent } from 'react';
import { cache, request, useApi, type Identity } from '../../lib/api';
import styles from '../../styles/runpod.module.css';

type Field = { name: string; label: string; hint?: string; optional?: boolean; secret?: boolean };
type Setup = { name: string; help: string; fields: readonly Field[]; guideLabel: string; guideUrl: string };
const apiKey = { name: 'apiKey', label: 'API key', secret: true };
const setups = {
  lambda: {
    name: 'Lambda Cloud',
    help: 'Create an API key in Lambda Cloud. SCOPE verifies the key against the live instance catalog.',
    fields: [apiKey],
    guideLabel: 'Open Lambda API keys', guideUrl: 'https://cloud.lambda.ai/api-keys',
  },
  gcp: {
    name: 'Google Cloud',
    help: 'Compare Compute Engine GPU prices and check regional quota.',
    fields: [
      { name: 'projectId', label: 'Project ID', hint: 'Uses the project in the key by default', optional: true },
      { name: 'region', label: 'Compute region', hint: 'us-central1', optional: true },
    ],
    guideLabel: 'Create a service account key', guideUrl: 'https://cloud.google.com/iam/docs/keys-create-delete',
  },
  azure: {
    name: 'Microsoft Azure',
    help: 'Create a Microsoft Entra app registration and grant its service principal Reader on the subscription. Use the client secret value.',
    fields: [
      { name: 'tenantId', label: 'Directory (tenant) ID' },
      { name: 'clientId', label: 'Application (client) ID' },
      { name: 'clientSecret', label: 'Client secret value', secret: true },
      { name: 'subscriptionId', label: 'Subscription ID' },
      { name: 'location', label: 'Azure location', hint: 'eastus', optional: true },
      { name: 'resourceGroup', label: 'Resource group', optional: true },
    ],
    guideLabel: 'Create a service principal', guideUrl: 'https://learn.microsoft.com/entra/identity-platform/howto-create-service-principal-portal',
  },
  coreweave: {
    name: 'CoreWeave',
    help: 'Use the CoreWeave API access token and Kubernetes server from your kubeconfig. Grant permission to list pods in the selected namespace.',
    fields: [
      { name: 'apiKey', label: 'API token', secret: true },
      { name: 'namespace', label: 'Kubernetes namespace' },
      { name: 'endpoint', label: 'Kubernetes API endpoint', hint: 'https://k8s.coreweave.com', optional: true },
    ],
    guideLabel: 'Manage CoreWeave API access tokens', guideUrl: 'https://docs.coreweave.com/security/authn-authz/manage-api-access-tokens',
  },
  vast: {
    name: 'Vast.ai',
    help: 'Create an API key with permission to read your account and search GPU rental offers.',
    fields: [apiKey],
    guideLabel: 'Open Vast.ai API keys', guideUrl: 'https://cloud.vast.ai/manage-keys/',
  },
} satisfies Record<string, Setup>;
type Provider = keyof typeof setups;
type Connection = {
  provider: Provider; name: string; account: string; region: string | null; verifiedAt: string;
};

function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && Object.hasOwn(setups, value);
}

function ProviderForm({ provider }: { provider: Provider }) {
  const setup: Setup = setups[provider];
  const path = '/provider-connections';
  const result = useApi<{ connections: Connection[]; pricingEnabled?: boolean }>(path);
  const connection = result.data?.connections.find(row => row.provider === provider);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [offerCount, setOfferCount] = useState<number | null>(null);

  async function refresh() {
    await Promise.all([
      cache.invalidateQueries({ queryKey: [path] }),
      cache.invalidateQueries({ queryKey: ['/marketplace/connections'] }),
      cache.invalidateQueries({ predicate: query =>
        typeof query.queryKey[0] === 'string' && query.queryKey[0].startsWith('/marketplace?') }),
    ]);
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setPending(true);
    setError('');
    setOfferCount(null);
    try {
      const body: Record<string, unknown> = {};
      for (const field of setup.fields) {
        const value = data.get(field.name);
        if (typeof value === 'string' && value.trim()) body[field.name] = field.secret ? value : value.trim();
      }
      if (provider === 'gcp') {
        const file = data.get('serviceAccount');
        if (!(file instanceof File) || !file.size || file.size > 65536)
          throw new Error('Choose a service account JSON file up to 64 KB.');
        try { body.serviceAccount = JSON.parse(await file.text()); }
        catch { throw new Error('The selected file is not valid JSON.'); }
      }
      const result = await request<{ connection: Connection; offerCount: number }>(path + '/' + provider, 'POST', body);
      form.reset();
      setOfferCount(result.offerCount);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not connect to ' + setup.name + '.');
    } finally {
      setPending(false);
    }
  }

  async function disconnect() {
    if (!confirm('Disconnect the ' + setup.name + ' pricing connection?')) return;
    setPending(true);
    setError('');
    setOfferCount(null);
    try {
      await request(path + '/' + provider, 'DELETE');
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not disconnect this provider.');
    } finally {
      setPending(false);
    }
  }

  return <>
    <div className="page-head">
      <div><h1>Connect {setup.name}</h1><p>{setup.help}</p></div>
      <Link className="button" href="/connect">All providers</Link>
    </div>
    {provider === 'gcp' && <section className={`panel ${styles.setup}`}>
      <h2>Launch Google Cloud GPUs</h2>
      <p>Pair a runner on a VM with an attached Google Cloud service account. Google Cloud supplies credentials automatically.</p>
      <Link className="button primary" href="/settings/cloud-connections?provider=gcp">Set up Google Cloud runner</Link>
    </section>}
    {result.isError && <p className="error" role="alert">{result.error.message}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {connection && <p className="notice">Verified access to {connection.account}{connection.region && ' in ' + connection.region}.</p>}
    {offerCount !== null && <p role="status">{offerCount
      ? offerCount + (offerCount === 1 ? ' GPU offer found.' : ' GPU offers found.')
      : 'Connection verified. This account returned no priced GPU offers.'}</p>}
    <section className={`panel ${styles.setup}`}>
      <p>Credential connections provide price comparison. Existing provider runners handle GPU launches.</p>
      {result.isPending && <p role="status">Checking whether price comparison is enabled…</p>}
      {result.data?.pricingEnabled === false && <p role="status">This SCOPE installation has not configured encryption for provider credentials. Price comparison connections are unavailable.</p>}
      {result.isSuccess && result.data.pricingEnabled !== false && <>
      {provider === 'gcp' && <p>Enable Compute Engine and grant the service account Compute Viewer on the project.</p>}
      <p><a className="link" href={setup.guideUrl} target="_blank" rel="noreferrer">{setup.guideLabel}</a></p>
      <form className={styles.form} onSubmit={connect} autoComplete="off">
        {provider === 'gcp' && <label>Service account JSON<input type="file" name="serviceAccount" accept=".json,application/json" required /></label>}
        {setup.fields.map(field => <label key={field.name}>{field.label}
          <input name={field.name} type={field.secret ? 'password' : 'text'} required={!field.optional}
            placeholder={field.hint} autoComplete={field.secret ? 'new-password' : 'off'} />
        </label>)}
        <div className={styles.actions}>
          <button className="primary" type="submit" disabled={pending || result.isPending}>{pending ? 'Working…' : connection ? 'Replace credentials' : 'Verify and connect'}</button>
          {connection && <button type="button" disabled={pending} onClick={() => void disconnect()}>Disconnect</button>}
          <Link className="button" href="/marketplace">Compare GPU prices</Link>
        </div>
      </form>
      </>}
      {connection && result.data?.pricingEnabled === false &&
        <button type="button" disabled={pending} onClick={() => void disconnect()}>Disconnect</button>}
    </section>
  </>;
}

export default function ConnectProviderPage({ me }: { me?: Identity }) {
  const router = useRouter();
  if (!router.isReady) return null;
  const { provider } = router.query;
  if (!isProvider(provider)) return <><h1>Provider unavailable</h1><Link href="/connect">Browse providers</Link></>;
  if (me?.user?.role !== 'owner' && me?.user?.role !== 'admin')
    return <><h1>Connect {setups[provider].name}</h1><p>Workspace owners and admins manage provider connections.</p>
      <Link className="button" href="/marketplace">GPU marketplace</Link></>;
  return <ProviderForm key={provider} provider={provider} />;
}
