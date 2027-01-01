import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { CopyCode } from '../components/copy-code';
import { cache, request, useApi, type Identity } from '../lib/api';
import { providerLabels, type Provider as CloudProvider } from '../lib/providers';
import styles from '../styles/runpod.module.css';

type Provider = 'runpod' | 'aws';
type Gpu = { id: string; name: string; vramGb: number; hourlyUsd: number; pricePerSecond: number; available: boolean;
  region?: string; unavailable?: string | null };
type Session = {
  id: string;
  gpuName: string;
  hourlyUsd: number;
  status: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  canStop: boolean;
  error: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  runtimeSeconds: number;
  billingMinimumSeconds?: number;
  estimatedTotalCost: number;
  savingsUsd: number;
};
type SessionDetails = {
  session: Session;
  access?: ({ password: string; sshCommand: string | null } | { tunnelCommand: string; shellCommand: string }) &
    { jupyterUrl: string; consoleUrl: string } | null;
};

const prefixes = { runpod: '/runpod/', aws: '/aws-notebooks/' };
const labels = { runpod: 'Runpod', aws: 'AWS' };
const active = (session?: Session) => !!session && ['starting', 'running', 'stopping'].includes(session.status);
const dollars = (value: number, places = 2) => '$' + value.toFixed(places);

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours ? hours + 'h' : '', minutes ? minutes + 'm' : '', seconds % 60 + 's'].filter(Boolean).join(' ');
}

function ConnectionForm({ connected, busy, onConnect, onCancel }: {
  connected: boolean; busy: boolean; onConnect: (apiKey: string) => void; onCancel?: () => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = new FormData(event.currentTarget).get('apiKey');
    if (typeof key === 'string') onConnect(key.trim());
  }
  return (
    <section className={`panel ${styles.setup}`} aria-labelledby="runpod-connect">
      <h2 id="runpod-connect">{connected ? 'Replace Runpod API key' : 'Connect Runpod'}</h2>
      <p>Use a key with permission to read and manage Pods. Runpod bills the connected account directly.</p>
      <form className={styles.form} onSubmit={submit}>
        <label>
          Runpod API key
          <input name="apiKey" type="password" autoComplete="off" required maxLength={255} />
        </label>
        <a className="link" href="https://console.runpod.io/user/credentials" target="_blank" rel="noreferrer">
          Manage Runpod API keys <ArrowUpRight size={14} />
        </a>
        <div className={styles.actions}>
          <button className="primary" type="submit" disabled={busy}>
            {busy ? 'Connecting…' : 'Connect Runpod'}
          </button>
          {onCancel && <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>}
        </div>
      </form>
    </section>
  );
}

function SessionPanel({ provider, session, busy, onStop }: { provider: Provider; session: Session; busy: boolean; onStop: () => void }) {
  const details = useApi<SessionDetails>(prefixes[provider] + 'sessions/' + session.id, 5000, active(session));
  const current = active(session) ? details.data?.session ?? session : session;
  const access = current.status === 'running' ? details.data?.access : null;
  const [now, setNow] = useState(Date.now);
  const startedAt = current.startedAt ? Date.parse(current.startedAt) : null;
  const tick = active(current) && !current.stoppedAt && startedAt !== null;
  useEffect(() => {
    if (!tick) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [tick]);
  const seconds = tick ? Math.max(0, Math.floor((now - startedAt) / 1000)) : current.runtimeSeconds;
  const cost = tick ? Math.max(seconds, current.billingMinimumSeconds ?? 0) * current.hourlyUsd / 3600 :
    current.estimatedTotalCost;
  const status = {
    starting: 'Starting', running: 'Running', stopping: 'Stopping', stopped: 'Stopped', failed: 'Failed',
  }[current.status];
  return (
    <section className={`panel ${styles.session}`} aria-labelledby={'session-' + session.id}>
      <header>
        <h2 id={'session-' + session.id}>{current.gpuName} · {labels[provider]}</h2>
        <div className={styles.actions}>
          <span className={styles.status} data-status={current.status} role="status">{status}</span>
          <Link className="link" href={'/session/' + provider + '/' + session.id}>Session details</Link>
        </div>
      </header>
      {current.error && <p className="notice" role="alert">{current.error}</p>}
      {details.isError && active(current) && <p className="notice" role="alert">{details.error.message}</p>}
      {current.status === 'starting' && !current.error && <p>{labels[provider]} is provisioning your GPU. This can take a few minutes.</p>}
      {current.status !== 'failed' && (
        <dl className={styles.metrics}>
          <div><dt>Duration</dt><dd>{duration(seconds)}</dd></div>
          <div><dt>Estimated compute cost</dt><dd>{dollars(cost, 4)}</dd></div>
          <div><dt>Hourly rate</dt><dd>{dollars(current.hourlyUsd, 3)}</dd></div>
        </dl>
      )}
      {current.billingMinimumSeconds && current.status !== 'failed' &&
        <p className={styles.caption}>AWS compute has a {current.billingMinimumSeconds}-second billing minimum.</p>}
      {current.status === 'stopped' && current.savingsUsd > 0 && (
        <p>Estimated savings versus rounding up to full hours {dollars(current.savingsUsd, 4)}.</p>
      )}
      {access && 'tunnelCommand' in access && (
        <div className={styles.access}>
          <div>
            <h3>JupyterLab</h3>
            <p>Sign in to this AWS account with the AWS CLI and install the Session Manager plugin. Run the tunnel command and keep its terminal open.</p>
            <CopyCode label="Copy Jupyter tunnel command" code={access.tunnelCommand} />
            <p>JupyterLab may need a few more minutes to install after the instance starts.</p>
            <a className="button primary" href={access.jupyterUrl} target="_blank" rel="noreferrer">
              Open JupyterLab <ArrowUpRight size={14} />
            </a>
          </div>
          <div>
            <h3>Terminal</h3>
            <CopyCode label="Copy AWS session command" code={access.shellCommand} />
            <a className="link" href={access.consoleUrl} target="_blank" rel="noreferrer">
              Open Session Manager <ArrowUpRight size={14} />
            </a>
          </div>
        </div>
      )}
      {access && 'password' in access && (
        <div className={styles.access}>
          <div>
            <h3>JupyterLab</h3>
            <a className="button primary" href={access.jupyterUrl} target="_blank" rel="noreferrer">
              Open JupyterLab <ArrowUpRight size={14} />
            </a>
            <details>
              <summary>Show Jupyter password</summary>
              <CopyCode label="Copy Jupyter password" code={access.password} />
            </details>
          </div>
          <div>
            <h3>SSH</h3>
            {access.sshCommand && <CopyCode label="Copy SSH command" code={access.sshCommand} />}
            <p>Add your public SSH key to your Runpod account. {!access.sshCommand && 'Check the Pod’s Connect tab for SSH details.'}</p>
            <a className="link" href={access.consoleUrl} target="_blank" rel="noreferrer">
              Open Runpod Pods <ArrowUpRight size={14} />
            </a>
          </div>
        </div>
      )}
      {active(current) && (
        <div className={styles.actions}>
          <button className={styles.stop} type="button" disabled={busy || !current.canStop} onClick={onStop}>
            {busy ? 'Stopping…' : current.status === 'stopping' ? 'Retry stop' : 'Stop GPU'}
          </button>
          <small>Stopping terminates the {provider === 'aws' ? 'EC2 instance' : 'Pod'} and deletes its local files.</small>
        </div>
      )}
    </section>
  );
}

export default function GpuSessionsPage({ me }: { me?: Identity }) {
  const canConnect = me?.user?.role === 'owner' || me?.user?.role === 'admin';
  const canLaunch = me?.user?.role !== 'viewer';
  const workstations = useApi<{ sessions: (Session & { provider: CloudProvider; region: string })[] }>('/sessions/workstations', 5000);
  const connection = useApi<{ connection: { id: string; safetyWarning?: string } | null }>(prefixes.runpod + 'connection', 30000);
  const awsConnection = useApi<{ enabled: boolean; connection: { account: string; region: string; safetyWarning?: string } | null }>(prefixes.aws + 'connection', 30000);
  const connected = !!connection.data?.connection;
  const awsConnected = !!awsConnection.data?.connection;
  const sessions = useApi<{ sessions: Session[] }>(prefixes.runpod + 'sessions', 5000, connected);
  const awsSessions = useApi<{ sessions: Session[] }>(prefixes.aws + 'sessions', 5000, awsConnected);
  const gpus = useApi<{ gpus: Gpu[] }>(prefixes.runpod + 'gpus', undefined, connected);
  const awsGpus = useApi<{ gpus: Gpu[]; emptyReason?: 'missing-prices' | 'missing-instance-types' | null;
    quotas?: { g: number; p: number } | null }>(prefixes.aws + 'gpus', undefined, awsConnected);
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const providers = { runpod: { connected, sessions, gpus }, aws: { connected: awsConnected, sessions: awsSessions, gpus: awsGpus } };
  const enabled = (['runpod', 'aws'] as const).filter(provider => providers[provider].connected);
  const offers = enabled.flatMap(provider =>
    (providers[provider].gpus.data?.gpus ?? []).map(gpu => ({ ...gpu, provider })))
    .sort((a, b) => a.hourlyUsd - b.hourlyUsd);

  async function mutate<T>(provider: Provider, action: string, path: string, body?: object) {
    setPending(action);
    setError('');
    try {
      return await request<T>(prefixes[provider] + path, 'POST', body);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : labels[provider] + ' request failed.');
    } finally {
      setPending('');
    }
  }

  async function connect(apiKey: string) {
    const result = await mutate<{ connection: { id: string } }>('runpod', 'connect', 'connection', { apiKey });
    if (!result) return;
    cache.setQueryData([prefixes.runpod + 'connection'], result);
    setEditing(false);
    await gpus.refetch();
  }

  async function changeSession(provider: Provider, path: string, action: string, body?: object) {
    const prefix = prefixes[provider];
    const result = await mutate<SessionDetails>(provider, action, path, body);
    if (result) {
      const { session } = result;
      await cache.cancelQueries({ queryKey: [prefix + 'sessions'] });
      cache.setQueryData([prefix + 'sessions'], { sessions: [session] });
      await cache.cancelQueries({ queryKey: [prefix + 'sessions/' + session.id] });
      cache.setQueryData([prefix + 'sessions/' + session.id], result);
    }
    void providers[provider].sessions.refetch();
  }
  return (
    <>
      <div className="page-head">
        <div><h1>GPU sessions</h1><p>Launch JupyterLab on a GPU in your Runpod or AWS account.</p></div>
        <div className={styles.actions}>
          <Link className="button" href="/marketplace">Compare GPU prices</Link>
          {canConnect && connected && !editing && <button onClick={() => setEditing(true)}>Replace Runpod API key</button>}
          {canConnect && awsConnected && connection.isSuccess && !connected && !editing &&
            <button onClick={() => setEditing(true)}>Connect Runpod</button>}
          {canConnect && <Link className="button" href="/connect/aws">{awsConnected ? 'Manage AWS connection' : 'Connect AWS'}</Link>}
        </div>
      </div>
      {connection.isPending && <p role="status">Checking Runpod connection…</p>}
      {connection.isError && <p className="error" role="alert">{connection.error.message}{' '}
        <button onClick={() => connection.refetch()}>Retry</button></p>}
      {awsConnection.isError && <p className="error" role="alert">{awsConnection.error.message}{' '}
        <button onClick={() => awsConnection.refetch()}>Retry AWS connection</button></p>}
      {error && <p className="error" role="alert">{error}</p>}
      {[connection.data?.connection?.safetyWarning, awsConnection.data?.connection?.safetyWarning]
        .filter(Boolean).map(warning => <p key={warning} className="notice" role="alert">{warning}</p>)}
      {!!workstations.data?.sessions.length && <section className={`panel ${styles.catalog}`}>
        <h2>Paired SSH workstations</h2>
        {workstations.data.sessions.map(session => <p key={session.id}>
          <Link className="link" href={'/session/workstation/' + session.id}>{session.gpuName} · {providerLabels[session.provider]}</Link>
          {' · '}{session.region}{' · '}{session.status}
        </p>)}
      </section>}
      {enabled.length > 0 && <p>
        {connected && <span>Runpod connected. </span>}
        {awsConnection.data?.connection && <span>AWS connected in {awsConnection.data.connection.region}.</span>}
      </p>}
      {canConnect && (connection.data && !connected && !awsConnected && !awsConnection.isPending || editing) && (
        <ConnectionForm connected={connected} busy={!!pending} onConnect={connect}
          onCancel={editing ? () => { setEditing(false); setError(''); } : undefined} />
      )}
      {enabled.map(provider => {
        const list = providers[provider].sessions;
        const latest = list.data?.sessions[0];
        return <div key={provider}>
          {list.isError && <p className="error" role="alert">{list.error.message}</p>}
          {latest && <SessionPanel key={latest.id} provider={provider} session={latest} busy={!!pending}
            onStop={() => void changeSession(provider, 'sessions/' + latest.id + '/stop', provider + ':stop')} />}
        </div>;
      })}
      {enabled.length > 0 && <>
        <section className={`panel ${styles.catalog}`} aria-labelledby="session-gpus">
          <header>
            <h2 id="session-gpus">GPU offers</h2>
            <button onClick={() => enabled.forEach(provider => void providers[provider].gpus.refetch())}
              disabled={enabled.some(provider => providers[provider].gpus.isFetching)}>
              <RefreshCw size={14} /> Refresh availability
            </button>
          </header>
          {enabled.map(provider => {
            const query = providers[provider].gpus;
            if (query.isPending) return <p key={provider} role="status">Loading {labels[provider]} GPUs…</p>;
            if (query.isError) return <p key={provider} className="error" role="alert">{query.error.message}</p>;
            if (query.data?.gpus.length === 0) {
              if (provider !== 'aws') return <p key={provider}>No GPU offers were returned by {labels[provider]}.</p>;
              const { quotas, emptyReason } = awsGpus.data ?? {};
              return <div key={provider}>
                <p>{emptyReason === 'missing-prices' ? 'AWS reported GPU instance types but no matching on-demand prices.' :
                  emptyReason === 'missing-instance-types' ? 'AWS EC2 returned no supported GPU instance types for this connection.' :
                    'No AWS GPU offers were returned for this workspace.'}</p>
                {quotas && <p>Regional on-demand quota: {quotas.g} G-family vCPUs and {quotas.p} P-family vCPUs.</p>}
              </div>;
            }
          })}
          {offers.length > 0 && (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead><tr><th scope="col">GPU</th><th scope="col">Provider</th><th scope="col">VRAM</th><th scope="col">Hourly</th>
                  <th scope="col">Per second</th><th scope="col">Availability</th></tr></thead>
                <tbody>{offers.map(gpu => {
                  const list = providers[gpu.provider].sessions;
                  return <tr key={gpu.provider + ':' + gpu.id}>
                    <th scope="row">{gpu.name}{gpu.region && <small className={styles.offerDetail}>{gpu.id}</small>}</th>
                    <td>{labels[gpu.provider]}{gpu.region && <small className={styles.offerDetail}>{gpu.region}</small>}</td>
                    <td>{gpu.vramGb} GB</td><td>{dollars(gpu.hourlyUsd, 3)}</td>
                    <td>{dollars(gpu.pricePerSecond, 6)}</td>
                    <td>{!canLaunch ? (gpu.available ? 'Available' : gpu.unavailable ?? 'Unavailable') :
                      gpu.available && list.isSuccess && !active(list.data.sessions[0]) ?
                      <Link className="button" aria-label={'Start ' + (gpu.region ? gpu.id + ' on AWS' : gpu.name)}
                        href={{ pathname: '/start', query: { provider: gpu.provider, gpu: gpu.id } }}>Start GPU</Link> :
                      gpu.available ? 'Session unavailable' : gpu.unavailable ?? 'Unavailable'}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          )}
          <p className={styles.caption}>Providers may bill separately for storage and other usage. AWS offers are subject to quota and EC2 capacity at launch.</p>
        </section>
      </>}
    </>
  );
}
