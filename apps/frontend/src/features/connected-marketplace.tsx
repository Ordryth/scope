import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { ArrowUpRight, ChevronDown, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { cache, request, type Identity } from '../lib/api';
import { preferences } from '../lib/browser-storage';
import { providerLabels, type MarketplaceProvider } from '../lib/providers';
import { workstationKeySlot, type AccessMode, type SessionProvider } from '../lib/remote-access';
import styles from '../styles/connected-marketplace.module.css';

type Availability = 'available' | 'limited' | 'sold-out' | 'unknown';
type Offer = {
  id: string;
  provider: MarketplaceProvider;
  connectionName: string;
  region: string;
  gpu: string;
  instanceType: string;
  cards: number;
  hourlyUsd: number;
  pricePerSecond: number;
  availability: Availability;
  note?: string;
  updatedAt: string;
  stale: boolean;
  launch: SessionProvider | null;
  template?: string;
  jobSetup?: boolean;
  accessModes?: AccessMode[];
  best: boolean;
  savingsPercent: number | null;
};
type Model = { id: string; name: string; vramGb: number };
type Catalog = {
  groups: (Model & { options: Offer[] })[];
  models: Model[];
  connectedProviders: MarketplaceProvider[];
  connections: { id: string; name: string; provider: MarketplaceProvider; issue: string | null }[];
  updatedAt: string | null;
};

const statusLabels = { available: 'Available', limited: 'Limited', 'sold-out': 'Unavailable', unknown: 'Unconfirmed' };
const money = (value: number, precision: number) => '$' + value.toFixed(precision);

function OfferRow({ offer, refreshing, showConnection, launching, quickStart, hasPublicKey, canLaunch }: {
  offer: Offer; refreshing: boolean; showConnection: boolean; launching: string; quickStart: (offer: Offer) => void;
  hasPublicKey: boolean; canLaunch: boolean;
}) {
  const status = offer.stale ? 'stale' : offer.availability;
  const label = 'Start ' + offer.instanceType + ' on ' + providerLabels[offer.provider] + ' in ' + offer.region +
    (showConnection ? ' with ' + offer.connectionName : '');
  const readySsh = (offer.launch === 'runpod' || offer.launch === 'aws' || (offer.launch === 'workstation' && hasPublicKey)) &&
    offer.accessModes?.includes('ssh');
  return (
    <tr data-best={offer.best || undefined}>
      <th scope="row">
        {providerLabels[offer.provider]}
        <small>{offer.region}</small>
        {showConnection && <small>{offer.connectionName}</small>}
      </th>
      <td>{offer.gpu}{(offer.instanceType !== offer.gpu || offer.cards > 1) &&
        <small>{[offer.instanceType !== offer.gpu ? offer.instanceType : '', offer.cards > 1 ? offer.cards + ' GPUs' : ''].filter(Boolean).join(' · ')}</small>}</td>
      <td className={styles.rate}>
        <strong>{money(offer.hourlyUsd, 3)}</strong><small>{money(offer.pricePerSecond, 6)} / sec</small>
        {offer.best && <span className={styles.lowest}>Lowest price{offer.cards > 1 ? ' for ' + offer.cards + ' GPUs' : ''}</span>}
        {offer.savingsPercent !== null && <small className={styles.saving}>{offer.savingsPercent}% less than the next provider</small>}
      </td>
      <td>
        <span className={styles.status} data-status={status}>{offer.stale ? 'Stale quote' : statusLabels[offer.availability]}</span>
        {offer.note && <small className={styles.note}>{offer.note}</small>}
        {offer.stale && <small>Last quote <time dateTime={offer.updatedAt}>{new Date(offer.updatedAt).toLocaleString()}</time></small>}
      </td>
      <td>{canLaunch && (offer.launch && !offer.stale && !refreshing && !!offer.accessModes?.length ? <>
        {readySsh ? <>
          <button type="button" disabled={!!launching} aria-label={label} className={offer.best ? 'primary' : undefined}
            onClick={() => quickStart(offer)}>{launching === offer.id ? 'Starting…' : 'Start GPU'}</button>
          <small><Link className="link" href={'/start?offer=' + encodeURIComponent(offer.id)}
            aria-label={'Configure access for ' + offer.instanceType + ' on ' + providerLabels[offer.provider]}>Configure access</Link></small>
        </> : <Link href={'/start?offer=' + encodeURIComponent(offer.id)} className={'button' + (offer.best ? ' primary' : '')}
          aria-label={label}>Start GPU</Link>}
        {offer.launch === 'desktop' && <small>Desktop · {offer.template} · up to 1 hour</small>}
      </> : offer.launch === 'desktop' && !offer.stale && !refreshing ? <Link className="link" href="/desktop">Open desktop templates</Link> :
        offer.jobSetup && !offer.stale ? <Link className="link" href="/setup/first-job">Set up a job</Link> : null)}</td>
    </tr>
  );
}

export default function ConnectedMarketplace({ me }: { me?: Identity }) {
  const canLaunch = me?.user?.role !== 'viewer';
  const canConnect = me?.user?.role === 'owner' || me?.user?.role === 'admin';
  const router = useRouter();
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [memory, setMemory] = useState('');
  const [sort, setSort] = useState('price');
  const [available, setAvailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [launching, setLaunching] = useState('');
  const launchAttempt = useRef<{ body: string; key: string }>();
  const [publicKey, setPublicKey] = useState('');
  const slot = workstationKeySlot(me);
  useEffect(() => setPublicKey(slot ? preferences.getItem(slot) ?? '' : ''), [slot]);

  const filters = new URLSearchParams({ sort });
  if (provider) filters.set('provider', provider);
  if (model) filters.set('gpu', model);
  if (memory) filters.set('minVram', memory);
  if (available) filters.set('available', 'true');
  const path = '/marketplace?' + filters;
  const result = useQuery({
    queryKey: [path],
    queryFn: ({ signal }) => request<Catalog>(path, 'GET', undefined, undefined, signal),
    placeholderData: keepPreviousData,
    refetchInterval: 5 * 60_000,
  });
  const data = result.data;
  async function quickStart(offer: Offer) {
    if (launching) return;
    setLaunching(offer.id);
    setError('');
    try {
      const input = {
        offerId: offer.id, maxHourlyUsd: offer.hourlyUsd, accessMode: 'ssh',
        ...(offer.launch === 'workstation' && { publicKey }),
      };
      const body = JSON.stringify(input);
      if (launchAttempt.current?.body !== body) launchAttempt.current = { body, key: crypto.randomUUID() };
      const result = await request<{ session: { id: string } }>('/sessions/start', 'POST', input, undefined, undefined, launchAttempt.current.key);
      if (!result.session?.id) throw Error('The provider did not return a session ID.');
      launchAttempt.current = undefined;
      void cache.invalidateQueries({ queryKey: [offer.launch === 'aws' ? '/aws-notebooks/sessions' :
        offer.launch === 'workstation' ? '/sessions/workstations' : '/runpod/sessions'] });
      await router.push('/session/' + offer.launch + '/' + encodeURIComponent(result.session.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The GPU could not be started.');
    } finally {
      setLaunching('');
    }
  }

  async function refresh() {
    setRefreshing(true);
    setError('');
    try {
      const value = await request<Catalog>(path + '&refresh=true');
      await cache.cancelQueries({ queryKey: [path] });
      cache.setQueryData([path], value);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh prices.');
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div className="market-page">
      <header className="market-intro">
        <div>
          <h1>GPU marketplace</h1>
          <p>Compare GPUs from your connected accounts.</p>
        </div>
        <div className={styles.actions}>
          {canConnect && <Link className="button" href="/connect">Connect providers <ArrowUpRight size={14} /></Link>}
          <button type="button" onClick={() => void refresh()} disabled={refreshing || result.isFetching}>
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} /> Refresh prices
          </button>
        </div>
      </header>
      {(error || result.isError) && <p className="error" role="alert">{error || result.error?.message}</p>}
      {data?.connections.filter(connection => connection.issue).map(connection => (
        <p className="notice" role="status" key={connection.id}>{connection.name}. {connection.issue}</p>
      ))}
      <section className={styles.toolbar} aria-label="Price filters">
        <label>GPU model
          <select aria-label="GPU model" value={model} onChange={event => setModel(event.target.value)}>
            <option value="">All GPU models</option>
            {data?.models.map(model => <option key={model.id} value={model.id}>{model.name} · {model.vramGb} GB</option>)}
          </select>
        </label>
        <label>Provider
          <select aria-label="Provider" value={provider} onChange={event => setProvider(event.target.value)}>
            <option value="">All connected providers</option>
            {data?.connectedProviders.map(provider => <option key={provider} value={provider}>{providerLabels[provider]}</option>)}
          </select>
        </label>
        <details className={styles.moreFilters}>
          <summary><SlidersHorizontal size={15} aria-hidden="true" />
            {memory || available || sort !== 'price' ? 'More filters (active)' : 'More filters'}
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className={styles.extraFilters}>
            <label>Minimum VRAM
              <select aria-label="Minimum VRAM" value={memory} onChange={event => setMemory(event.target.value)}>
                <option value="">Any VRAM</option>
                {[16, 24, 32, 48, 80, 96, 141, 192].map(vram => <option key={vram} value={vram}>{vram} GB+</option>)}
              </select>
            </label>
            <label>Sort by
              <select aria-label="Sort by" value={sort} onChange={event => setSort(event.target.value)}>
                <option value="price">Lowest price</option><option value="vram">Highest VRAM</option><option value="availability">Availability</option>
              </select>
            </label>
            <label className={styles.checkbox}>
              <input type="checkbox" checked={available} onChange={event => setAvailable(event.target.checked)} /> Available only
            </label>
          </div>
        </details>
      </section>
      {(result.isPending || result.isPlaceholderData) && <p role="status">Loading GPU offers…</p>}
      {data && <div className={styles.summary}>
        <span>{data.groups.length === 1 ? '1 GPU model' : data.groups.length + ' GPU models'}</span>
        <span>{data.connectedProviders.length === 1 ? '1 provider connected' : data.connectedProviders.length + ' providers connected'}</span>
        {data.updatedAt && <span>Latest quote <time dateTime={data.updatedAt}>{new Date(data.updatedAt).toLocaleString()}</time></span>}
      </div>}
      {data?.connectedProviders.length === 0 && <section className={styles.empty}>
        <h2>No connected providers</h2>
        <p>GPU offers appear here after a workspace administrator connects a cloud account.</p>
        {canConnect && <Link className="button primary" href="/connect">Connect a provider</Link>}
      </section>}
      {!!data?.connectedProviders.length && !data.groups.length && (
        <p className={styles.empty}>{data.models.length ? 'No GPU offers match these filters.' : 'No GPU offers are available from your connections.'}</p>
      )}
      {data?.groups.map(group => (
        <section className={`panel ${styles.group}`} key={group.id} aria-labelledby={'gpu-' + group.id}>
          <header>
            <h2 id={'gpu-' + group.id}>{group.name}</h2>
            <span>{group.vramGb} GB per GPU</span>
          </header>
          <div className="table-scroll">
            <table>
              <thead><tr><th scope="col">Provider</th><th scope="col">Configuration</th>
                <th scope="col">USD / hour</th><th scope="col">Availability</th><th scope="col">Session</th></tr></thead>
              <tbody>{group.options.map(offer => <OfferRow key={offer.id} offer={offer}
                showConnection={data.connections.filter(connection => connection.provider === offer.provider).length > 1}
                refreshing={result.isPlaceholderData || refreshing} launching={launching} hasPublicKey={!!publicKey}
                canLaunch={canLaunch} quickStart={offer => void quickStart(offer)} />)}</tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}
