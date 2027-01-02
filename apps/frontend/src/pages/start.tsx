import { useEffect, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useMutation } from '@tanstack/react-query';
import { BookOpen, Monitor, Terminal } from 'lucide-react';
import { AwsLaunchCheck, awsLaunchIssue, type AwsPreflight } from '../features/aws-launch-check';
import { cache, request, useApi, type Identity } from '../lib/api';
import { preferences } from '../lib/browser-storage';
import { providerLabels, type MarketplaceProvider } from '../lib/providers';
import { accessLabels, workstationKeySlot, type AccessMode, type SessionProvider } from '../lib/remote-access';
import styles from '../styles/remote-access.module.css';

type LaunchOffer = {
  id: string;
  provider: MarketplaceProvider;
  gpu: string;
  instanceType: string;
  region: string;
  connectionName: string;
  hourlyUsd: number;
  stale: boolean;
  launch: SessionProvider | null;
  accessModes?: AccessMode[];
  diskGb?: number;
};
type LaunchCatalog = {
  groups: { options: LaunchOffer[] }[];
  connectedProviders?: MarketplaceProvider[];
  connections?: { id: string; name: string; issue: string | null }[];
};
const catalogPath = '/marketplace?sort=price';
const methods = {
  desktop: { Icon: Monitor, summary: 'Use a Linux desktop in your browser.' },
  ssh: { Icon: Terminal, summary: 'Connect from a local terminal or VS Code.' },
  jupyter: { Icon: BookOpen, summary: 'Open notebooks and a terminal in your browser.' },
};

export default function StartGpuPage({ me }: { me?: Identity }) {
  const router = useRouter();
  const requested = typeof router.query.offer === 'string' ? router.query.offer : '';
  const [selectedId, setSelectedId] = useState('');
  const [preferredAccess, setPreferredAccess] = useState<AccessMode>();
  const [pending, setPending] = useState(false);
  const [maxMinutes, setMaxMinutes] = useState(60);
  const launchAttempt = useRef<{ body: string; key: string }>();
  const [publicKey, setPublicKey] = useState('');
  const slot = workstationKeySlot(me);
  useEffect(() => { if (slot) setPublicKey(preferences.getItem(slot) ?? ''); }, [slot]);
  const [error, setError] = useState('');
  const [showAwsCheck, setShowAwsCheck] = useState(false);
  const market = useApi<LaunchCatalog>(catalogPath, 300_000);
  const refresh = useMutation({
    mutationFn: () => request<LaunchCatalog>(catalogPath + '&refresh=true'),
    onSuccess: async value => {
      await cache.cancelQueries({ queryKey: [catalogPath] });
      cache.setQueryData([catalogPath], value);
    },
  });
  const offers = (market.data?.groups ?? []).flatMap(group => group.options)
    .filter(offer => !offer.stale && offer.launch && offer.accessModes?.length);
  const { gpu, provider } = router.query;
  const offer = selectedId || requested ? offers.find(offer => offer.id === (selectedId || requested)) :
    typeof gpu === 'string' ? offers.find(offer => offer.instanceType === gpu && offer.provider === provider) : offers[0];
  const modes = (['ssh', 'desktop', 'jupyter'] as const).filter(method => offer?.accessModes?.includes(method));
  const mode = preferredAccess && modes.includes(preferredAccess) ? preferredAccess : modes[0];
  const canCheckAws = !!me?.user && me.user.role !== 'viewer';
  const awsSelected = offer?.launch === 'aws';
  const checkAws = canCheckAws && (awsSelected || showAwsCheck ||
    (!offer && (provider === 'aws' || market.data?.connectedProviders?.includes('aws'))));
  const awsCheck = useApi<AwsPreflight>('/aws-notebooks/preflight', undefined, checkAws);
  const awsIssue = awsSelected && offer && awsCheck.data ? awsLaunchIssue(awsCheck.data, offer, mode) : null;
  const awsReady = !awsSelected || !!awsCheck.data && !awsCheck.isError && !awsCheck.isFetching && !awsIssue;
  const alternatives = (awsIssue || !offer && (requested || gpu)) ? offers.filter(row => row.id !== offer?.id).slice(0, 3) : [];

  function choose(id: string) {
    setSelectedId(id);
    setPreferredAccess(undefined);
    setError('');
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!offer?.launch || !mode || pending || !awsReady || refresh.isPending) return;
    setPending(true);
    setError('');
    try {
      const input = {
        offerId: offer.id, maxHourlyUsd: offer.hourlyUsd, accessMode: mode,
        ...(offer.launch === 'workstation' && { publicKey }),
        ...((offer.launch === 'aws' || offer.launch === 'runpod') && { maxMinutes }),
      };
      const body = JSON.stringify(input);
      if (launchAttempt.current?.body !== body) launchAttempt.current = { body, key: crypto.randomUUID() };
      const result = await request<{ id?: string; session?: { id: string } }>('/sessions/start', 'POST', input,
        undefined, undefined, launchAttempt.current.key);
      const id = result.session?.id ?? result.id;
      if (!id) throw Error('The provider did not return a session ID.');
      launchAttempt.current = undefined;
      if (offer.launch === 'workstation' && slot) preferences.setItem(slot, publicKey.trim());
      void cache.invalidateQueries({ queryKey: [offer.launch === 'aws' ? '/aws-notebooks/sessions' :
        offer.launch === 'workstation' ? '/sessions/workstations' : '/' + offer.launch + '/sessions'] });
      await router.push('/session/' + offer.launch + '/' + encodeURIComponent(id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The GPU could not be started.');
      setPending(false);
    }
  }

  if (me?.user?.role === 'viewer') return <div className="page-head">
    <div><h1>GPU access</h1><p>Your viewer role allows you to browse GPU offers.</p></div>
    <Link className="button" href="/marketplace">Compare prices</Link>
  </div>;

  return <>
    <div className="page-head">
      <div><h1>Start GPU</h1><p>Choose a GPU and how you want to connect.</p></div>
      <div className={styles.actions}>
        <Link className="button" href="/marketplace">Compare prices</Link>
        {canCheckAws && !checkAws && <button type="button" onClick={() => setShowAwsCheck(true)}>Check AWS</button>}
        <button type="button" onClick={() => refresh.mutate()} disabled={pending || refresh.isPending || market.isFetching}>
          {refresh.isPending ? 'Refreshing…' : 'Refresh offers'}
        </button>
      </div>
    </div>
    {market.isPending && <p role="status">Loading GPU offers…</p>}
    {(refresh.error || market.isError) && <p role="alert" className="error">{refresh.error?.message ?? market.error?.message}</p>}
    {market.data?.connections?.filter(connection => connection.issue).map(connection => (
      <p key={connection.id} className="notice" role="status">{connection.name}. {connection.issue}</p>
    ))}
    {market.isSuccess && !offers.length && <div className="notice">
      No offers are ready for remote access. <Link className="link" href="/runpod">Check GPU sessions</Link>
      {' · '}<Link className="link" href="/connect">Connect providers</Link>
    </div>}
    {checkAws && <AwsLaunchCheck data={awsCheck.data} busy={awsCheck.isFetching} error={awsCheck.error?.message}
      canConnect={me?.user?.role === 'owner' || me?.user?.role === 'admin'}
      selectedType={awsSelected ? offer?.instanceType : undefined} refresh={() => void awsCheck.refetch()} />}
    {offers.length > 0 && <form onSubmit={start} className={styles.launchForm}>
      <label className={styles.field}>
        GPU offer
        <select aria-label="GPU offer" disabled={!router.isReady || pending} value={offer?.id ?? ''} onChange={event => choose(event.target.value)}>
          {!offer && <option value="" disabled>Choose another GPU</option>}
          {offers.map(offer => <option key={offer.id} value={offer.id}>
            {offer.gpu} · {providerLabels[offer.provider]} · {offer.region} · {offer.connectionName} · ${offer.hourlyUsd.toFixed(3)}/h
          </option>)}
        </select>
      </label>
      {!offer && (requested || gpu) && <p className="notice">The selected offer is no longer available.</p>}
      {awsIssue && <p role="status" className="notice">{awsIssue}</p>}
      {!!alternatives.length && <section className={`panel ${styles.machine}`} aria-label="Alternative GPU offers">
        <h2>Alternative GPU offers</h2>
        <ul className={styles.checkCandidates}>
          {alternatives.map(row => <li key={row.id}>
            <button type="button" disabled={pending || refresh.isPending} onClick={() => choose(row.id)}>
              Choose {row.gpu} · {providerLabels[row.provider]} · {row.region} · {row.connectionName} · ${row.hourlyUsd.toFixed(3)}/h
            </button>
          </li>)}
        </ul>
      </section>}
      {offer && <fieldset className={styles.methods} disabled={pending}>
        <legend>Access method</legend>
        {modes.map(method => {
          const { Icon, summary } = methods[method];
          return <label className={styles.method} data-selected={mode === method} key={method}>
            <input type="radio" name="access" aria-label={accessLabels[method]} value={method}
              checked={mode === method} onChange={() => setPreferredAccess(method)} />
            <Icon size={21} aria-hidden="true" />
            <strong>{accessLabels[method]}</strong>
            <span>{summary}</span>
          </label>;
        })}
      </fieldset>}
      {offer?.launch === 'workstation' && <label className={styles.field}>
        SSH public key
        <textarea required maxLength={2048} value={publicKey} onChange={event => setPublicKey(event.target.value)}
          placeholder="ssh-ed25519 AAAA…" spellCheck={false} />
        <span>Generate a key with <code>ssh-keygen -t ed25519</code> if needed, then paste the contents of the <code>.pub</code> file.</span>
      </label>}
      {(offer?.launch === 'aws' || offer?.launch === 'runpod') && <label className={styles.field}>
        Maximum runtime (minutes)
        <input type="number" min={1} max={1440} required disabled={pending}
          value={maxMinutes || ''} onChange={event => setMaxMinutes(Number(event.target.value))} />
        <span>Estimated compute cost up to ${(offer.hourlyUsd * maxMinutes / 60).toFixed(2)}. Storage and network charges may apply.</span>
      </label>}
      {offer && <section className={`panel ${styles.machine}`}>
        <h2>Machine</h2>
        {awsSelected && awsCheck.data?.connection?.region === offer.region ?
          <p>AWS bills account {awsCheck.data.connection.account}.</p> :
          <p>{providerLabels[offer.provider]} bills the account connected as {offer.connectionName}.</p>}
        {offer.launch === 'runpod' && <p>Ubuntu 22.04, CUDA 12.4, Python 3 and root access.</p>}
        {offer.launch === 'aws' && <p>Ubuntu with NVIDIA drivers and sudo access. Connect through AWS Session Manager.</p>}
        {offer.launch === 'desktop' && <p>Isolated Linux desktop on your paired runner. The session can run for up to one hour.</p>}
        {offer.launch === 'workstation' && <p>Dedicated Ubuntu VM with NVIDIA drivers and sudo access. The session can run for up to one hour.</p>}
        {offer.diskGb && <p>{offer.diskGb} GB storage.</p>}
        <p>Stopping terminates the machine and may delete its files. Save your work before the deadline.</p>
        {offer.launch === 'runpod' && mode === 'ssh' && <p>Add your public SSH key in Runpod before launching.</p>}
        {offer.launch === 'aws' && <p>Browser and SSH tunnels use the AWS CLI and Session Manager plugin on your computer.</p>}
      </section>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className={styles.actions}>
        <button className="primary" type="submit" disabled={!router.isReady || !offer || !mode || pending || !awsReady || refresh.isPending}>
          {pending ? 'Starting…' : offer ? 'Start GPU · $' + offer.hourlyUsd.toFixed(3) + '/h' : 'Start GPU'}
        </button>
      </div>
    </form>}
  </>;
}
