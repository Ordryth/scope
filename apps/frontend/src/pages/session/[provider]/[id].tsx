import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { CopyCode } from '../../../components/copy-code';
import { cache, request, useApi, type Identity } from '../../../lib/api';
import { providerLabels, type Provider } from '../../../lib/providers';
import { accessLabels, type AccessMode, type SessionProvider } from '../../../lib/remote-access';
import styles from '../../../styles/remote-access.module.css';
import sessionStyles from '../../../styles/runpod.module.css';

type Session = {
  id: string; gpuName: string; provider?: Provider; status: string; accessMode: AccessMode | null;
  startedAt: string | null; stoppedAt: string | null; expiresAt?: string; region?: string; canStop: boolean;
  hourlyUsd: number; runtimeSeconds: number; estimatedTotalCost: number; billingMinimumSeconds?: number;
  savingsUsd?: number;
  error?: string | null;
};
type Access = {
  jupyterUrl?: string; password?: string; tunnelCommand?: string;
  desktopUrl?: string; desktopPassword?: string; desktopTunnelCommand?: string; desktopManageUrl?: string;
  desktopPasswordCommand?: string;
  sshCommand?: string | null; sshConfig?: string; sshAlias?: string; sshKeyName?: string;
  sshHost?: string; sshUser?: string; sshPort?: number;
  forwardCommand?: string; uploadCommand?: string; downloadCommand?: string;
  shellCommand?: string; consoleUrl?: string;
};
type Details = { session: Session; access?: Access | null };
const terminal = (status?: string) => status === 'stopped' || status === 'failed';

function duration(seconds: number) {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = seconds % 60;
  return [h ? h + 'h' : '', m ? m + 'm' : '', s + 's'].filter(Boolean).join(' ');
}

function AccessPanel({ access, preferred, provider }: { access: Access; preferred: AccessMode | null; provider: SessionProvider }) {
  const [selection, setSelection] = useState<AccessMode>();
  const modes: AccessMode[] = [];
  if (access.sshCommand || access.shellCommand || provider === 'runpod') modes.push('ssh');
  if (access.desktopUrl || access.desktopManageUrl) modes.push('desktop');
  if (access.jupyterUrl) modes.push('jupyter');
  const defaultMode = preferred && modes.includes(preferred) ? preferred : modes.includes('jupyter') ? 'jupyter' : modes[0];
  const mode = selection && modes.includes(selection) ? selection : defaultMode;
  return <section className={`panel ${styles.machine}`} aria-label="Connection details">
    <div className={styles.actions} role="group" aria-label="Connection method">
      {modes.map(method => <button type="button" key={method} aria-pressed={method === mode}
        className={method === mode ? 'primary' : undefined} onClick={() => setSelection(method)}>{accessLabels[method]}</button>)}
    </div>
    {mode === 'desktop' && <div className={styles.instructions}>
      <h2>Desktop</h2>
      {access.desktopTunnelCommand && <>
        <p>Sign in with the AWS CLI. Run this command using the Session Manager plugin and keep the terminal open.</p>
        <CopyCode label="Copy desktop tunnel command" code={access.desktopTunnelCommand} />
      </>}
      {access.desktopPassword && <details>
        <summary>Show desktop password</summary>
        <CopyCode label="Copy desktop password" code={access.desktopPassword} />
      </details>}
      {access.desktopPasswordCommand && <details>
        <summary>Get the desktop password</summary>
        <p>Open a Session Manager shell and run the password command on the instance.</p>
        {access.shellCommand && <CopyCode label="Copy Session Manager shell command" code={access.shellCommand} />}
        <CopyCode label="Copy desktop password command" code={access.desktopPasswordCommand} />
      </details>}
      <a className="button primary" href={access.desktopUrl ?? access.desktopManageUrl} target="_blank" rel="noreferrer">
        Open desktop in browser <ArrowUpRight size={14} />
      </a>
    </div>}
    {mode === 'jupyter' && <div className={styles.instructions}>
      <h2>JupyterLab</h2>
      {access.tunnelCommand && <>
        <p>Run the tunnel command through the AWS CLI and keep the terminal open.</p>
        <CopyCode label="Copy Jupyter tunnel command" code={access.tunnelCommand} />
      </>}
      {access.password && <details>
        <summary>Show Jupyter token</summary>
        <CopyCode label="Copy Jupyter token" code={access.password} />
      </details>}
      <a className="button primary" href={access.jupyterUrl} target="_blank" rel="noreferrer">Open JupyterLab <ArrowUpRight size={14} /></a>
    </div>}
    {mode === 'ssh' && <div className={styles.instructions}>
      <h2>SSH and terminal</h2>
      {provider === 'runpod' && <p>Use the private key that matches the public key registered in Runpod.</p>}
      {access.sshHost && <dl className={sessionStyles.metrics}>
        <div><dt>Host</dt><dd>{access.sshHost}</dd></div>
        <div><dt>User</dt><dd>{access.sshUser}</dd></div>
        <div><dt>Port</dt><dd>{access.sshPort}</dd></div>
      </dl>}
      {access.sshCommand && <CopyCode label="Copy SSH command" code={access.sshCommand} />}
      {access.sshConfig && <details>
        <summary>Connect from VS Code</summary>
        <p>Add this entry to your local <code>~/.ssh/config</code>.
          {access.sshKeyName && ' Set IdentityFile to the private key for EC2 key pair ' + access.sshKeyName + '.'}</p>
        <CopyCode label="Copy SSH config" code={access.sshConfig} />
        <p>In VS Code, install Remote - SSH and choose <strong>Remote-SSH: Connect to Host</strong>. Select <code>
          {access.sshAlias ?? access.sshCommand?.replace(/^ssh /, '')}</code>.</p>
      </details>}
      <CopyCode label="Copy GPU check" code="nvidia-smi" />
      {access.forwardCommand && <details>
        <summary>Open ComfyUI or another remote web app locally</summary>
        <p>Start the remote app on <code>127.0.0.1:8188</code>. Add the SSH config above, run the tunnel locally, and keep its terminal open.</p>
        <CopyCode label="Copy app tunnel" code={access.forwardCommand} />
        <a className="link" href="http://127.0.0.1:8188" target="_blank" rel="noreferrer">Open local app tunnel</a>
      </details>}
      {access.uploadCommand && access.downloadCommand && <details>
        <summary>Render a local Blender project on the GPU</summary>
        <p>Add the SSH config above, save the scene locally as <code>project.blend</code>, and upload it. Install Blender on the workstation and enable Cycles GPU rendering in your scene.</p>
        <CopyCode label="Copy Blender upload" code={access.uploadCommand} />
        <p>Run the render command in the GPU terminal and download the output from a local terminal.</p>
        <CopyCode label="Copy GPU render command" code={'mkdir -p ~/render && blender -b ~/project.blend -o "$HOME/render/frame_" -a -- --cycles-device CUDA'} />
        <CopyCode label="Copy render download" code={access.downloadCommand} />
      </details>}
      {provider === 'runpod' && !access.sshConfig && <p>VS Code needs a direct SSH endpoint. Check the Pod’s Connect tab for its endpoint.</p>}
      {access.shellCommand && <CopyCode label="Copy Session Manager shell command" code={access.shellCommand} />}
      {access.consoleUrl && <a className="link" href={access.consoleUrl} target="_blank" rel="noreferrer">
        Open {provider === 'aws' ? 'Session Manager' : 'Runpod Pods'} <ArrowUpRight size={14} />
      </a>}
    </div>}
    {mode !== 'ssh' && provider !== 'desktop' && <p className={styles.caption}>
      Browser services may take a few minutes to finish installing after the machine starts.
    </p>}
  </section>;
}

export default function RemoteSessionPage({ me }: { me?: Identity }) {
  const { query, isReady } = useRouter();
  const provider = query.provider;
  const valid = provider === 'runpod' || provider === 'aws' || provider === 'desktop' || provider === 'workstation';
  const path = valid && typeof query.id === 'string' ? '/sessions/' + provider + '/' + encodeURIComponent(query.id) : '';
  const result = useQuery({
    queryKey: [path],
    queryFn: ({ signal }) => request<Details>(path, 'GET', undefined, undefined, signal),
    enabled: !!path,
    refetchInterval: query => terminal(query.state.data?.session.status) ? false : 5000,
  });
  const [error, setError] = useState('');
  const [stopping, setStopping] = useState(false);
  const [extending, setExtending] = useState(false);
  const [extraMinutes, setExtraMinutes] = useState(30);
  const [now, setNow] = useState(Date.now);
  const session = result.data?.session;
  const team = useApi<{ alerts: { email: string; threshold: number }[]; workspace: { monthlyLimitAction: 'alert' | 'stop' } }>(
    '/team', 15000, !!me?.user && !!session && !terminal(session.status));
  const budgetAlert = team.data?.alerts.find(alert => alert.email === me?.user?.email);
  const startedAt = session?.startedAt ? Date.parse(session.startedAt) : null;
  const ticking = startedAt !== null && !session?.stoppedAt && !terminal(session?.status);
  const deadline = (provider === 'runpod' || provider === 'aws') && session?.expiresAt && !terminal(session.status)
    ? Date.parse(session.expiresAt) : undefined;
  const clockActive = ticking || deadline !== undefined;
  useEffect(() => {
    if (!clockActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [clockActive]);
  const remaining = deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - now) / 1000));
  const seconds = ticking ? Math.max(0, Math.floor((now - startedAt) / 1000)) : (session?.runtimeSeconds ?? 0);
  const cost = session && ticking ? Math.max(seconds, session.billingMinimumSeconds ?? 0) * session.hourlyUsd / 3600 :
    (session?.estimatedTotalCost ?? 0);

  async function stop() {
    setStopping(true);
    setError('');
    try {
      const stopped = await request<Details>(path + '/stop', 'POST');
      await cache.cancelQueries({ queryKey: [path] });
      cache.setQueryData([path], stopped);
      void cache.invalidateQueries({ queryKey: [provider === 'aws' ? '/aws-notebooks/sessions' : '/' + provider + '/sessions'] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not stop the session.');
    } finally {
      setStopping(false);
    }
  }

  async function extend() {
    setExtending(true);
    setError('');
    try {
      const updated = await request<Details>(path + '/extend', 'POST', { minutes: extraMinutes, expectedExpiresAt: session?.expiresAt });
      await cache.cancelQueries({ queryKey: [path] });
      cache.setQueryData<Details>([path], previous => ({ ...previous, session: updated.session }));
      void cache.invalidateQueries({ queryKey: ['/team'] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not extend the session.');
    } finally {
      setExtending(false);
    }
  }

  if (isReady && !path) return <><h1>GPU session unavailable</h1><Link href="/runpod">GPU sessions</Link></>;
  return <>
    <div className="page-head">
      <div><h1>{session?.gpuName ?? 'GPU session'}</h1>
        {valid && <p>{session?.provider ? providerLabels[session.provider] :
          provider === 'aws' || provider === 'runpod' ? providerLabels[provider] : 'GPU workstation'}
          {session?.region && ' · ' + session.region}</p>}
      </div>
      <Link className="button" href={provider === 'desktop' ? '/desktop' : '/runpod'}>GPU sessions</Link>
    </div>
    {result.isPending && <p role="status">Loading session…</p>}
    {(error || result.isError) && <p className="error" role="alert">{error || result.error?.message}</p>}
    {session && <section className={`panel ${sessionStyles.session}`} aria-label="Session status and cost">
      <div className={styles.actions}>
        <span className={sessionStyles.status} data-status={session.status} role="status">
          {session.status.charAt(0).toUpperCase() + session.status.slice(1)}
        </span>
        {!terminal(session.status) && <button type="button" className={sessionStyles.stop}
          disabled={stopping || !session.canStop} onClick={() => void stop()}>
          {stopping ? 'Stopping…' : session.status === 'stopping' ? 'Retry stop' : 'Stop GPU'}
        </button>}
      </div>
      {session.error && <p className="notice" role="alert">{session.error}</p>}
      {budgetAlert && <p className="notice" role="status">You reached {budgetAlert.threshold}% of your monthly spending limit.
        {budgetAlert.threshold === 100 && team.data?.workspace.monthlyLimitAction === 'stop' && ' SCOPE will request termination of your running sessions.'}
      </p>}
      {remaining === 0 && <p className="notice" role="alert">The deadline has passed. The machine may still be billing until your provider confirms termination.</p>}
      {remaining !== undefined && remaining > 0 && remaining <= 300 &&
        <p className="notice" role="status">This session will terminate within five minutes. Save files you need before it stops.</p>}
      {!result.data?.access && !terminal(session.status) && session.status !== 'stopping' &&
        <p>Connection details appear when the machine is ready.</p>}
      <dl className={sessionStyles.metrics}>
        <div><dt>Duration</dt><dd>{duration(seconds)}</dd></div>
        <div><dt>Estimated compute cost</dt><dd>${cost.toFixed(4)}</dd></div>
        <div><dt>Hourly rate</dt><dd>${session.hourlyUsd.toFixed(3)}</dd></div>
        {remaining !== undefined && <div><dt>Time until auto-stop</dt><dd>{duration(remaining)}</dd></div>}
      </dl>
      {remaining !== undefined && remaining > 0 && session.status === 'running' &&
        <form className={styles.actions} onSubmit={event => { event.preventDefault(); void extend(); }}>
          <label>Extra minutes <input type="number" min={1} max={1440} required disabled={extending || stopping}
            value={extraMinutes || ''} onChange={event => setExtraMinutes(Number(event.target.value))} /></label>
          <button type="submit" disabled={extending || stopping}>{extending ? 'Extending…' : 'Extend runtime'}</button>
        </form>}
      {session.status === 'stopped' && !!session.savingsUsd &&
        <p>Estimated savings versus rounding up to full hours ${session.savingsUsd.toFixed(4)}.</p>}
      <p className={styles.caption}>
        {session.billingMinimumSeconds ? 'AWS compute has a ' + session.billingMinimumSeconds + '-second billing minimum. ' : ''}
        {terminal(session.status) ? 'Your provider bills the connected account.' : 'Stopping terminates the machine and may delete its files.'}
      </p>
    </section>}
    {valid && session && result.data?.access && session.status === 'running' &&
      <AccessPanel key={session.id} access={result.data.access} preferred={session.accessMode} provider={provider} />}
  </>;
}
