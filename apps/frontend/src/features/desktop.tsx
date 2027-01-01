import { useEffect } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { ArrowRight, ArrowUpRight, Cpu } from 'lucide-react';
import { Badge, Head, Panel, State } from '../components/ui';
import { hostedSession, labels, request, useApi } from '../lib/api';
import styles from './desktop.module.css';

type Template = { id: string; minVramGb: number; minDiskGb: number };
type Offer = {
  connectionId: string;
  name: string;
  provider: string;
  region: string;
  gpuType: string;
  instanceType: string;
  cards: number;
  hourlyUsd: number;
  templates: string[];
  available?: boolean;
  vramGb: number;
  diskGb: number;
};
type DesktopConnection = { id: string; name: string; provider: string; region: string; issue?: string };
type Catalog = { connections: DesktopConnection[]; gpus: Offer[] };
type Session = {
  id: string;
  status: string;
  error: string | null;
  provider: string;
  region: string;
  gpuType: string;
  cards: number;
  instanceType: string;
  hourlyUsd: number;
  estimatedTotalCost: number;
  runtimeSeconds: number;
  expiresAt: string;
  autoStopAfterMinutes: number;
};
const ended = (s: Session) => ['failed', 'stopped'].includes(s.status);
const usd = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(n);
const path = (id: string) => '/desktop/sessions/' + encodeURIComponent(id);

function GpuList({ catalog, templates }: { catalog: Catalog; templates: Template[] }) {
  const router = useRouter();
  const launch = useMutation({
    mutationFn: ({ offer, templateId }: { offer: Offer; templateId: string }) =>
      request<Session>('/desktop/start', 'POST', {
        connectionId: offer.connectionId,
        instanceType: offer.instanceType,
        gpuType: offer.gpuType,
        maxHourlyUsd: offer.hourlyUsd,
        templateId,
      }),
    onSuccess: async (session) => {
      await router.push('/desktop/' + session.id);
    },
  });
  const issues = catalog.connections.filter((c) => c.issue);
  return (
    <>
      {catalog.gpus.length > 0 ? (
        <ul className={styles.gpus} aria-label="Cloud GPUs">
          {catalog.gpus.map((offer) => {
            const compatible = templates.filter((t) =>
              offer.templates.includes(t.id) && offer.vramGb >= t.minVramGb && offer.diskGb >= t.minDiskGb,
            );
            const image = compatible.find((t) => t.id === 'base') ?? compatible[0];
            const available = offer.available !== false && !!image;
            const provider = labels[offer.provider] || offer.provider;
            const source = [...new Set([provider, ...offer.name.split(' · ')])].join(' · ');
            const name = (offer.cards > 1 ? offer.cards + ' × ' : '') + offer.gpuType.toUpperCase();
            const rowKey = JSON.stringify([offer.connectionId, offer.instanceType, offer.gpuType, offer.cards]);
            return (
              <li key={rowKey} className={styles.gpu}>
                <span className={styles.icon} aria-hidden="true"><Cpu size={21} /></span>
                <div className={styles.machine}>
                  <strong>{name}</strong>
                  <span>{offer.vramGb} GB{offer.cards > 1 ? ' per GPU' : ''}</span>
                  <small>{source} · {offer.region} · {offer.instanceType}</small>
                </div>
                <span className={styles.rate}>{usd(offer.hourlyUsd)}<small>/hr</small></span>
                <button
                  type="button"
                  className="button primary"
                  aria-label={available ? `Start ${name} on ${offer.name} in ${offer.region}` : `${name} unavailable`}
                  disabled={!available || launch.isPending}
                  onClick={() => image && launch.mutate({ offer, templateId: image.id })}
                >
                  {!available ? 'Unavailable' : launch.isPending && launch.variables.offer === offer ? 'Starting…' : 'Start'}
                  {available && <ArrowRight size={14} aria-hidden="true" />}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={styles.empty}>
          {catalog.connections.length ? 'No desktop GPUs available.' : 'Connect a cloud account to see its GPUs.'}
        </p>
      )}
      {issues.map((c) => <p key={c.id} className={styles.issue}><strong>{c.name}</strong> · {c.issue}</p>)}
      {launch.isError && <p role="alert" className={styles.error}>{launch.error.message}</p>}
    </>
  );
}

export function Desktops() {
  const router = useRouter();
  const templates = useApi<Template[]>('/desktop/templates');
  const offers = useApi<Catalog>('/desktop/gpus', 60000);
  const sessions = useApi<Session[]>('/desktop/sessions', 5000);
  const activeId = sessions.data?.find((s) => !ended(s))?.id;
  const showHistory = router.query.history === '1';
  useEffect(() => {
    if (router.isReady && activeId && !showHistory) {
      void router.replace('/desktop/' + activeId);
    }
  }, [activeId, router, showHistory]);
  return (
    <div className={styles.page}>
      <Head
        title="GPU desktops"
        sub="Start a GPU in your cloud account. Desktops stop after 60 minutes idle or 4 hours total."
        actions={<Link href="/settings/cloud-connections" className="link">Cloud connections <ArrowUpRight size={14} /></Link>}
      />
      <State q={sessions}>
        {(rows) => (
          <>
            {!activeId && (
              <State q={offers}>
                {(catalog) => (
                  <State q={templates}>
                    {(ts) => <GpuList catalog={catalog} templates={ts} />}
                  </State>
                )}
              </State>
            )}
            {rows.length > 0 && (
              <section className={styles.sessions}>
                <h2>Your sessions</h2>
                <ul className={styles.sessionList}>
                  {rows.map((s) => (
                    <li key={s.id}>
                      <Link href={'/desktop/' + s.id}>
                        <span><strong>{s.gpuType.toUpperCase()}</strong> · {labels[s.provider] || s.provider} · {s.region}</span>
                        <Badge value={s.status} />
                        <ArrowUpRight size={15} aria-hidden="true" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </State>
    </div>
  );
}
export function DesktopSession({ id }: { id: string }) {
  const q = useApi<Session>(path(id), 4000, !!id);
  const stop = useMutation({
    mutationFn: async () => {
      await request(path(id) + '/stop', 'POST');
      await q.refetch();
    },
  });
  return (
    <State q={q}>
      {(s) => (
        <>
          <Head title={s.gpuType + ' desktop'} sub={[s.provider, s.region, s.instanceType].join(' · ')} />
          <Panel title="Session">
            <div className="desktop-form">
              <Badge value={s.status} />
              <p>
                {s.cards} {s.cards === 1 ? 'GPU' : 'GPUs'} · {Math.floor(s.runtimeSeconds / 60)} min · Estimated compute{' '}
                {usd(s.estimatedTotalCost)} at {usd(s.hourlyUsd)}/hr
              </p>
              <p>
                Idle shutdown after {s.autoStopAfterMinutes} minutes. Deadline{' '}
                {new Date(s.expiresAt).toLocaleString()}.
              </p>
              {s.status === 'pending' && <p>Waiting for your cloud connection to accept the desktop.</p>}
              {s.status === 'provisioning' && <p>Your provider is allocating the selected machine.</p>}
              {s.status === 'starting' && <p>The worker is preparing the desktop display.</p>}
              {s.status === 'stopping' && <p>Waiting for the cloud provider to release this workload.</p>}
              {s.error && <p role="alert">{s.error}</p>}
              {s.status === 'running' && (
                <Link
                  href={'/desktop/connect/' + s.id}
                  target={hostedSession ? '_blank' : undefined}
                  rel="noopener noreferrer"
                  className="button primary"
                >
                  Open desktop in browser
                </Link>
              )}
              {s.status === 'running' && (
                <Link
                  href={'/desktop/connect/' + s.id + '?download=1'}
                  target={hostedSession ? '_blank' : undefined}
                  rel="noopener noreferrer"
                  className="button"
                >
                  Download Workspace files
                </Link>
              )}
              {!ended(s) && (
                <>
                  <p>
                    Save files in the Workspace folder and download them before stopping. Stopping deletes the
                    temporary disk.
                  </p>
                  <button
                    type="button"
                    className="button"
                    disabled={stop.isPending || s.status === 'stopping'}
                    onClick={() => stop.mutate()}
                  >
                    Stop desktop
                  </button>
                </>
              )}
              {stop.isError && <p role="alert">{stop.error.message}</p>}
            </div>
          </Panel>
          <Link className="link" href="/desktop?history=1">
            All desktops
          </Link>
        </>
      )}
    </State>
  );
}
