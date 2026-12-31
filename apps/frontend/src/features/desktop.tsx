import { useState } from 'react';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { Badge, Empty, Head, Panel, State } from '../components/ui';
import { base, hostedSession, request, saveFile, useApi, type Identity } from '../lib/api';

type Template = { id: string; name: string; description: string; minVramGb: number; minDiskGb: number };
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
  vramGb: number;
  diskGb: number;
};
type Session = {
  id: string;
  status: string;
  error: string | null;
  provider: string;
  region: string;
  gpuType: string;
  templateId: string;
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

function PairGateway() {
  const connections = useApi<{
    connections: { id: string; name: string; provider: string; status: string }[];
  }>('/cloud-connections');
  const [id, setId] = useState(''),
    [origin, setOrigin] = useState('');
  const pair = useMutation({
    mutationFn: async () => {
      const p = await request<object>('/desktop/connections/' + id + '/pair', 'POST', { origin });
      saveFile(
        new Blob([JSON.stringify({ ...p, apiOrigin: new URL(base, location.origin).origin }, null, 2)], {
          type: 'application/json',
        }),
        'desktop-pairing.json',
      );
    },
  });
  return (
    <details className="desktop-pair">
      <summary>Pair a desktop gateway</summary>
      <p>
        Run the gateway in your cloud account to enable interactive sessions. Pairing replaces the previous
        credential. Keep the downloaded file private.
      </p>
      <State q={connections}>
        {(data) => (
          <form
            className="cli-job-fields"
            onSubmit={(e) => {
              e.preventDefault();
              pair.mutate();
            }}
          >
            <label>
              Cloud connection
              <select required value={id} onChange={(e) => setId(e.target.value)}>
                <option value="">Choose a verified connection</option>
                {data.connections
                  .filter((c) => c.status === 'verified' && c.provider !== 'runpod')
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} · {c.provider}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Gateway origin
              <input
                type="url"
                required
                placeholder="https://desktop.example.com"
                value={origin}
                onChange={(e) => setOrigin(e.target.value)}
              />
            </label>
            <button className="button" disabled={pair.isPending}>
              Download pairing file
            </button>
          </form>
        )}
      </State>
      {pair.isError && <p role="alert">{pair.error.message}</p>}
      <a className="link" href="https://github.com/Ordryth/scope/tree/main/deploy/desktop">
        Gateway installation instructions
      </a>
      {' · '}
      <a className="link" href={base + '/runner/source.tar.gz'} download>
        Download the gateway and image sources
      </a>
    </details>
  );
}
function Launch({ templates, offers }: { templates: Template[]; offers: Offer[] }) {
  const router = useRouter();
  const [template, setTemplate] = useState('base'),
    [machine, setMachine] = useState('');
  const [idle, setIdle] = useState(60),
    [hours, setHours] = useState(4);
  const selected = templates.find((t) => t.id === template);
  const available = offers.filter(
    (o) =>
      selected &&
      o.templates.includes(template) &&
      o.vramGb >= selected.minVramGb &&
      o.diskGb >= selected.minDiskGb,
  );
  const key = (o: Offer) => JSON.stringify([o.connectionId, o.instanceType]);
  const current = available.find((o) => key(o) === machine) ?? available[0];
  const launch = useMutation({
    mutationFn: async () => {
      if (!current) throw Error('Select an online GPU.');
      const s = await request<Session>('/desktop/start', 'POST', {
        connectionId: current.connectionId,
        instanceType: current.instanceType,
        gpuType: current.gpuType,
        templateId: template,
        maxHours: hours,
        autoStopAfterMinutes: idle,
        maxHourlyUsd: current.hourlyUsd,
      });
      await router.push('/desktop/' + s.id);
    },
  });
  return (
    <form
      className="desktop-form"
      onSubmit={(e) => {
        e.preventDefault();
        launch.mutate();
      }}
    >
      <div className="cli-job-fields">
        <label>
          Workspace template
          <select value={template} onChange={(e) => setTemplate(e.target.value)}>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          GPU and connection
          <select
            disabled={!available.length}
            value={current ? key(current) : ''}
            onChange={(e) => setMachine(e.target.value)}
          >
            {!available.length && <option value="">No online offer for this template</option>}
            {available.map((o) => (
              <option key={key(o)} value={key(o)}>
                {o.cards} × {o.gpuType} · {o.name} · {o.region} · {usd(o.hourlyUsd)}/hr
              </option>
            ))}
          </select>
        </label>
        <label>
          Idle shutdown (minutes)
          <input
            required
            type="number"
            min={1}
            max={240}
            value={idle}
            onChange={(e) => setIdle(Number(e.target.value))}
          />
        </label>
        <label>
          Maximum duration (hours)
          <input
            required
            type="number"
            min={1}
            max={24}
            value={hours}
            onChange={(e) => setHours(Number(e.target.value))}
          />
        </label>
      </div>
      {selected && <p>{selected.description}</p>}
      {current ? (
        <p>
          <strong>{usd(current.hourlyUsd)} per machine-hour</strong> · Up to {usd(current.hourlyUsd * hours)}{' '}
          in estimated compute. Your provider bills your account.
        </p>
      ) : (
        <p>
          Choose another template or pair an online desktop gateway on a{' '}
          <Link href="/settings/cloud-connections">verified cloud connection</Link>.
        </p>
      )}
      <button className="button primary" disabled={!current || launch.isPending}>
        {launch.isPending ? 'Starting…' : 'Start GPU desktop'}
      </button>
      {launch.isError && <p role="alert">{launch.error.message}</p>}
    </form>
  );
}
export function Desktops({ me }: { me?: Identity }) {
  const templates = useApi<Template[]>('/desktop/templates'),
    offers = useApi<Offer[]>('/desktop/offers', 15000);
  const sessions = useApi<Session[]>('/desktop/sessions', 5000);
  return (
    <>
      <Head title="GPU desktops" sub="Open an interactive Linux workspace on a GPU in your cloud account." />
      <Panel title="Start a desktop">
        <State q={templates}>
          {(ts) => <State q={offers}>{(os) => <Launch templates={ts} offers={os} />}</State>}
        </State>
      </Panel>
      <Panel title="Your sessions">
        <State q={sessions}>
          {(rows) =>
            rows.length ? (
              <ul className="desktop-list">
                {rows.map((s) => (
                  <li key={s.id}>
                    <Link href={'/desktop/' + s.id}>
                      {s.gpuType} · {s.templateId}
                    </Link>
                    <span>
                      {s.provider} · {s.region}
                    </span>
                    <Badge value={s.status} />
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No desktop sessions yet.</Empty>
            )
          }
        </State>
      </Panel>
      {me?.user && ['admin', 'owner'].includes(me.user.role) && <PairGateway />}
    </>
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
                {s.templateId} · {s.cards} GPU · {Math.floor(s.runtimeSeconds / 60)} min · Estimated compute{' '}
                {usd(s.estimatedTotalCost)} at {usd(s.hourlyUsd)}/hr
              </p>
              <p>
                Idle shutdown after {s.autoStopAfterMinutes} minutes. Deadline{' '}
                {new Date(s.expiresAt).toLocaleString()}.
              </p>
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
          <Link className="link" href="/desktop">
            All desktops
          </Link>
        </>
      )}
    </State>
  );
}
