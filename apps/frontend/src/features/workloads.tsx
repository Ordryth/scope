import { preferences } from '../lib/browser-storage';
import { useEffect, useState, type FormEvent } from 'react';
import { CopyCode } from '../components/copy-code';
import { RunPreview } from './run-preview';
import { useRunSettings } from './run-settings';
import { useRunAccount } from './cloud-connections';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useSearchParams } from '../lib/search-params';

import { useMutation } from '@tanstack/react-query';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  Plus,
  RotateCcw,
  Search,
  Square,
  Terminal,
} from 'lucide-react';
import {
  base,
  cache,
  date,
  dollars,
  key,
  hostedSession,
  submitJob,
  labels,
  providers,
  request,
  saveFile,
  terminal,
  useApi,
  useHardware,
  useDeployments,
  type Deployment,
  type Job,
  type Page,
} from '../lib/api';
import { Badge, Empty, Head, JobsTable, Modal, Panel, State } from '../components/ui';
const statuses = [
  'pending',
  'queued',
  'running',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
];
function useAction() {
  return useMutation({
    mutationFn: (fn: () => Promise<void>) => fn(),
    onSuccess: () => {
      void cache.invalidateQueries();
    },
  });
}
export function Jobs() {
  const d = useDeployments(),
    [filters, set] = useState<Record<string, string>>({}),
    [cursors, move] = useState<string[]>([]);
  const change = (k: string, v: string) => {
    set({ ...filters, [k]: v });
    move([]);
  };
  const q = new URLSearchParams({ order: 'recent', limit: '20' });
  for (const [k, v] of Object.entries(filters)) if (v) q.set(k, v);
  if (cursors.length) q.set('after', cursors.at(-1)!);
  const valid =
    (!filters.search || /^(job_)?[0-9a-f-]{1,36}$/i.test(filters.search)) &&
    (!filters.start || !filters.end || filters.start <= filters.end);
  const jobs = useApi<Page<Job>>('/jobs?' + q, 2000, valid);
  return (
    <>
      <Head title="Jobs" sub="Monitor executions, inspect logs, and review job results." />
      <div className="filters">
        <label className="search">
          <Search size={16} />
          <input
            placeholder="Search job ID"
            aria-label="Search job ID"
            value={filters.search || ''}
            onChange={(e) => change('search', e.target.value.trim())}
          />
        </label>
        {[
          ['status', 'All statuses', statuses.map((x) => [x, x])],
          ['provider', 'All providers', providers.map((x) => [x, labels[x]])],
          ['deploymentId', 'All deployments', (d.data || []).map((x) => [x.id, x.name])],
        ].map((item) => {
          const [k, title, opts] = item as [string, string, string[][]];
          return (
            <select
              aria-label={title}
              key={k}
              value={filters[k] || ''}
              onChange={(e) => change(k, e.target.value)}
            >
              <option value="">{title}</option>
              {opts.map(([v, t]) => (
                <option key={v} value={v}>
                  {t}
                </option>
              ))}
            </select>
          );
        })}
        <label>
          From
          <input type="date" onChange={(e) => change('start', e.target.value)} />
        </label>
        <label>
          To
          <input type="date" onChange={(e) => change('end', e.target.value)} />
        </label>
      </div>
      <Panel title="Job history">
        {!valid ? (
          <Empty>Enter a valid job ID prefix and date range.</Empty>
        ) : (
          <State q={jobs}>
            {(p) => (
              <>
                <JobsTable jobs={p.data} deps={d.data} />
                <div className="pager">
                  <span>Page {cursors.length + 1}</span>
                  <button disabled={!cursors.length} onClick={() => move(cursors.slice(0, -1))}>
                    <ChevronLeft size={14} />
                    Previous
                  </button>
                  <button
                    disabled={!p.pageInfo.hasMore}
                    onClick={() => move([...cursors, p.pageInfo.endCursor!])}
                  >
                    Next
                    <ChevronRight size={14} />
                  </button>
                </div>
              </>
            )}
          </State>
        )}
      </Panel>
    </>
  );
}
function Logs({ id, notify }: { id: string; notify: string }) {
  const [messages, set] = useState<string[]>([]),
    [err, error] = useState(''),
    [retry, bump] = useState(0);
  useEffect(() => {
    let stop = false,
      timer: ReturnType<typeof setTimeout>,
      attempt = 0,
      token: string | undefined;
    const abort = new AbortController();
    set([]);
    error('');
    async function poll() {
      try {
        const params = new URLSearchParams({ page: '1', attempt: String(attempt) });
        if (token) params.set('token', token);
        const p = await request<{
          messages: string[];
          attempt: number;
          token?: string;
          caughtUp: boolean;
          terminal: boolean;
        }>('/jobs/' + id + '/logs?' + params, 'GET', undefined, key(), abort.signal);
        if (stop) return;
        set((old) => old.concat(p.messages));
        token = p.token;
        attempt = p.attempt;
        if (!(p.terminal && p.caughtUp)) timer = setTimeout(poll, p.caughtUp ? 2000 : 50);
      } catch (ex) {
        if (!stop) error((ex as Error).message);
      }
    }
    void poll();
    return () => {
      stop = true;
      abort.abort();
      clearTimeout(timer);
    };
  }, [id, retry]);
  return (
    <Panel
      title="Execution logs"
      action={
        <small>
          <Terminal size={13} /> {terminal(notify) ? 'Finished' : 'Live'}
        </small>
      }
    >
      {err ? (
        <div className="notice">
          {err}
          <button onClick={() => bump(retry + 1)}>Retry</button>
        </div>
      ) : (
        <pre className="logs">
          {messages.length ? messages.join('\n') : 'Waiting for log events…'}
        </pre>
      )}
    </Panel>
  );
}
function waitTime(start: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(start)) / 1000));
  if (!Number.isFinite(seconds)) return 'an unknown duration';
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
  return Math.floor(seconds / 3600) + 'h ' + (Math.floor(seconds / 60) % 60) + 'm';
}
export function JobDetail() {
  const id = String(useRouter().query.id || ''),
    q = useApi<Job>('/jobs/' + encodeURIComponent(id), 2000),
    nav = useRouter().push,
    act = useAction(),
    [confirm, set] = useState('');
  const account = useRunAccount(confirm === 'rerun');
  const settings = useRunSettings(account.bound, account.provider);
  const [last, setLast] = useState<string>();
  const [example, showExample] = useState(false);
  useEffect(() => {
    const s = q.data?.status;
    if (
      s &&
      last &&
      !terminal(last) &&
      terminal(s) &&
      preferences.getItem('console.notifications') === 'on' &&
      'Notification' in window &&
      Notification.permission === 'granted'
    )
      new Notification('Job ' + s, { body: id });
    if (s) setLast(s);
  }, [q.data?.status, id, last]);
  async function output() {
    const path = '/jobs/' + id + '/output';
    const link = await request<{ url?: string; local?: boolean }>(path + '?link=1');
    if (link.url) {
      const target = new URL(link.url);
      if (target.username || target.password || !['http:', 'https:'].includes(target.protocol))
        throw Error('Unsupported download URL');
      if (location.protocol === 'https:' && target.protocol !== 'https:')
        throw Error('The provider must supply an HTTPS download URL.');
      const a = document.createElement('a');
      a.href = target.href;
      a.rel = 'noreferrer';
      a.click();
      return;
    }
    const res = await fetch(base + path, {
      credentials: hostedSession ? 'same-origin' : 'omit',
      headers: key() ? { Authorization: 'Bearer ' + key() } : {},
      redirect: 'error',
    });
    if (!res.ok) throw Error('Download failed');
    saveFile(await res.blob(), id + '.tar');
  }
  return (
    <>
      <Link className="back" href="/jobs">
        <ArrowLeft size={14} />
        Jobs
      </Link>
      <State q={q}>
        {(j) => (
          <>
            <Head
              title="Job details"
              sub={j.id}
              actions={
                <>
                  <Badge value={j.status} />
                  {j.status === 'completed' && j.outputUrl && (
                    <button
                      className="primary"
                      disabled={act.isPending}
                      onClick={() => act.mutate(output)}
                    >
                      <Download size={14} />
                      Download result
                    </button>
                  )}
                  <button
                    disabled={act.isPending}
                    onClick={() => {
                      account.select(j.connectionId ?? '');
                      settings.reset(
                        j.execution ? (j.execution.spot ? 'spotOnly' : 'onDemand') : 'auto',
                      );
                      set(terminal(j.status) ? 'rerun' : 'cancel');
                    }}
                  >
                    {terminal(j.status) ? <RotateCcw size={14} /> : <Square size={14} />}{' '}
                    {terminal(j.status) ? 'Re-run' : 'Cancel job'}
                  </button>
                </>
              }
            />
            {act.error && <p className="error">{act.error.message}</p>}
            {['pending', 'queued'].includes(j.status) && (
              <div className="notice queue-status">
                <strong>
                  {j.status === 'queued' ? 'Queued' : 'Pending'} for{' '}
                  {waitTime(j.queuedAt ?? j.createdAt)}
                </strong>
                <p>
                  {j.statusReason ||
                    (j.status === 'queued'
                      ? 'Waiting for execution to start. This page updates automatically.'
                      : 'Submission received. Checking placement.')}
                </p>
                <small>
                  {j.providerUpdatedAt
                    ? 'Last provider update: ' + date(j.providerUpdatedAt)
                    : 'Last checked by dashboard: ' +
                      new Date(q.dataUpdatedAt).toLocaleTimeString()}
                </small>
                {j.statusReason && /quota|vcpu.limit/i.test(j.statusReason) && (
                  <p>Ask your cloud administrator to check the GPU quota for this region.</p>
                )}
                {j.execution?.spot && (
                  <p>
                    To switch to on-demand, cancel this job, wait for cancellation, then choose
                    Re-run and review the new estimate.
                  </p>
                )}
              </div>
            )}
            {j.error && <div className="notice">{j.error}</div>}
            <div className="twocol">
              <Panel title="Execution">
                <dl className="details">
                  {Object.entries({
                    GPU: j.gpuTypeUsed,
                    'Elapsed execution time': j.startedAt && (j.completedAt || !terminal(j.status))
                      ? Math.max(0, Math.round(((j.completedAt ? Date.parse(j.completedAt) : Date.now()) - Date.parse(j.startedAt)) / 1000)) + ' s'
                      : null,
                    Provider: labels[j.providerUsed || ''] || j.providerUsed,
                    Region: j.regionUsed,
                    'Provider state': j.providerState,
                    Instance: j.execution?.instanceType,
                    Strategy: j.executionMode,
                    Priority: j.priority,
                    Attempt: j.attempt == null ? null : j.attempt + ' / ' + j.maxAttempts,
                    'Error code': j.errorCode,
                    Deployment: j.deploymentId,
                  }).map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>
                        {k === 'Deployment' ? (
                          <Link className="link" href={'/deployments/' + v}>
                            {j.deploymentId.slice(0, 15)}
                          </Link>
                        ) : (
                          v || '—'
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Panel>
              <Panel title="Execution cost estimate">
                <dl className="details">
                  {Object.entries({
                    'GPU seconds': j.cost?.gpuSeconds,
                    'Rate per GPU-second': dollars(j.cost?.ratePerSecond),
                    ...(j.cost?.pricePerHour != null && {
                      'Execution rate per hour': dollars(j.cost.pricePerHour),
                    }),
                    ...(j.execution?.priceBasis && { 'AWS pricing basis': j.execution.priceBasis === 'zonal-spot-history' ? 'EC2 Spot history in the execution zone' : 'Regional Spot quote (estimated)' }),
                    'Recorded cost': dollars(j.cost?.totalCostUsd),
                    ...(Number(j.cost?.scopeFeeUsd) > 0 && {
                      'Cloud cost': dollars(j.cost?.cloudCostUsd),
                      'Historical SCOPE fee': dollars(j.cost?.scopeFeeUsd),
                    }),
                    'Savings vs AWS':
                      j.cost?.savings?.vsAws == null ? '—' : j.cost.savings.vsAws + '%',
                    'Spot savings': j.cost?.saved,
                    ...(j.cost?.savings?.vsBestAlternative != null && {
                      'Savings vs best alternative': j.cost.savings.vsBestAlternative + '%',
                    }),
                    ...(j.cost?.interruptions != null && { Interruptions: j.cost.interruptions }),
                    ...(j.cost?.spotPricePerHour != null && {
                      'Spot per hour': dollars(j.cost.spotPricePerHour),
                      'On-demand per hour': dollars(j.cost.onDemandPricePerHour),
                      'On-demand equivalent': dollars(j.cost.onDemandWouldBe),
                      'Last resumed checkpoint': j.cost.resumedFrom,
                    }),
                  }).map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v ?? '—'}</dd>
                    </div>
                  ))}
                </dl>
              </Panel>
            </div>
            {j.connectionId && j.execution && j.input && typeof j.input === 'object' && !Object.keys(j.input).length ? (
              <Panel title="Repeat from your terminal">
                <CopyCode label="Copy repeat command" code={'scope run ' + j.deploymentId + ' --connection ' + j.connectionId + (j.execution.spot ? ' --spot-only' : ' --no-spot') + ' --wait'} />
              </Panel>
            ) : null}
            <Panel title="Timeline">
              <div className="timeline">
                {[
                  ['Created', j.createdAt],
                  ['Queued', j.queuedAt],
                  ['Running', j.startedAt],
                  [terminal(j.status) ? j.status : 'Finished', j.completedAt],
                ].map(([k, v]) => (
                  <div className={v ? 'done' : ''} key={k}>
                    <i />
                    <strong>{k}</strong>
                    <small>{date(v)}</small>
                  </div>
                ))}
              </div>
              {!!j.attempts?.length && (
                <ul className="attempts">
                  {j.attempts.map((a) => (
                    <li key={a.attempt}>
                      Attempt {a.attempt} · {a.region} ·{' '}
                      {a.outcome || (terminal(j.status) ? 'no outcome reported' : 'in progress')}
                      {a.provider && ' · ' + (labels[a.provider] || a.provider)}
                      {a.started && ' · ' + date(a.started)}
                      {a.ended && ' to ' + date(a.ended)}
                      {a.reason && ' · ' + a.reason}
                      {a.resumedFrom && ' · resumed from ' + a.resumedFrom}
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <div className="twocol">
              <Panel title="Input">
                <pre>{JSON.stringify(j.input, null, 2)}</pre>
              </Panel>
              <Panel
                title="Output"
                action={
                  j.outputUrl && (
                    <button onClick={() => act.mutate(output)}>
                      <Download size={14} />
                      Download
                    </button>
                  )
                }
              >
                <pre>{j.output == null ? 'No output yet.' : JSON.stringify(j.output, null, 2)}</pre>
              </Panel>
            </div>
            <details
              className="api-example"
              open={example}
              onToggle={(e) => showExample(e.currentTarget.open)}
            >
              <summary>Get this job through the API</summary>
              {example && (
                <CopyCode
                  label="Copy API example"
                  code={
                    'const response = await fetch(' +
                    JSON.stringify(
                      new URL(base + '/jobs/' + encodeURIComponent(id), location.origin).href,
                    ) +
                    ', {\n  headers: { Authorization: "Bearer " + process.env.SCOPE_API_KEY }\n});\nconsole.log(await response.json());'
                  }
                />
              )}
            </details>
            <Logs key={id} id={id} notify={j.status} />
            <Modal
              title={confirm === 'cancel' ? 'Cancel this job?' : 'Run this input again?'}
              open={!!confirm}
              close={() => set('')}
            >
              <p>
                {confirm === 'cancel'
                  ? 'Cancellation may take a moment. For cloud jobs, your provider can charge for resources already used.'
                  : 'The new job uses this deployment, input, and the cloud account selected below.'}
              </p>
              {confirm === 'rerun' && (
                <>
                  {account.field}
                  <RunPreview
                    id={j.deploymentId}
                    input={JSON.stringify(j.input ?? {})}
                    settings={settings}
                    bound={account.bound}
                    connectionId={account.estimateConnection}
                  />
                </>
              )}
              <button
                className="primary"
                disabled={
                  act.isPending || (confirm === 'rerun' && (!account.valid || !settings.valid))
                }
                onClick={() =>
                  act.mutate(async () => {
                    if (confirm === 'cancel') await request('/jobs/' + id + '/cancel', 'POST', {});
                    else {
                      const n = await submitJob('rerun-' + id, {
                        deploymentId: j.deploymentId,
                        input: j.input ?? {},
                        options: settings.options,
                        ...settings.submitFields,
                        ...account.options(),
                      });
                      nav('/jobs/' + n.id);
                    }
                    set('');
                  })
                }
              >
                Confirm
              </button>
              {act.error && <p className="error">{act.error.message}</p>}
            </Modal>
          </>
        )}
      </State>
    </>
  );
}
function Editor({ deployment, close }: { deployment?: Deployment; close: () => void }) {
  const hardware = useHardware();
  const act = useAction(),
    nav = useRouter().push;
  const [name, setName] = useState(deployment?.name || ''),
    [image, setImage] = useState(deployment?.containerImage || ''),
    [gpu, setGpu] = useState(deployment?.gpuType || 'auto'),
    [count, setCount] = useState(String(deployment?.gpuCount ?? 1)),
    [advanced, setAdvanced] = useState(
      JSON.stringify(
        {
          timeoutSeconds: deployment?.timeoutSeconds ?? 300,
          minWorkers: deployment?.minWorkers ?? 0,
          maxWorkers: deployment?.maxWorkers ?? 10,
          minVramGb: deployment?.minVramGb ?? null,
          envVars: deployment?.envVars ?? {},
        },
        null,
        2,
      ),
    );
  function submit(e: FormEvent) {
    e.preventDefault();
    act.mutate(async () => {
      const result = await request<Deployment>(
        '/deployments' + (deployment ? '/' + deployment.id : ''),
        deployment ? 'PATCH' : 'POST',
        { ...JSON.parse(advanced), name, containerImage: image, gpuType: gpu, gpuCount: Number(count) },
      );
      close();
      nav('/deployments/' + result.id);
    });
  }
  return (
    <Modal title={deployment ? 'Edit deployment' : 'Create deployment'} open close={close}>
      <form onSubmit={submit}>
        <label>
          Name
          <input required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Container image
          <input
            required
            placeholder="registry/model@sha256:…"
            value={image}
            onChange={(e) => setImage(e.target.value)}
          />
        </label>
        <label>
          GPU
          <select value={gpu} onChange={(e) => setGpu(e.target.value)}>
            {(hardware.data?.deploymentTypes ?? [...new Set(['auto', gpu])]).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          GPUs per job
          <input type="number" min="1" max="256" step="1" required value={count} onChange={e => setCount(e.target.value)} />
        </label>
        <details>
          <summary>Advanced configuration</summary>
          <textarea
            aria-label="Advanced deployment configuration"
            rows={7}
            value={advanced}
            onChange={(e) => setAdvanced(e.target.value)}
          />
        </details>
        {act.error && <p className="error">{act.error.message}</p>}
        <button className="primary" disabled={act.isPending}>
          Save deployment
        </button>
      </form>
    </Modal>
  );
}
export function Deployments() {
  const [lookup, setLookup] = useState('');
  const [match, setMatch] = useState('');
  const d = useDeployments(match);
  const [params, setParams] = useSearchParams();
  const create = params.get('create') === '1';
  const set = (open: boolean) => setParams(open ? { create: '1' } : {}, { replace: true });
  return (
    <>
      <Head
        title="Deployments"
        sub="Manage the containers and GPU configurations your jobs run on."
        actions={
          <button className="primary" onClick={() => set(true)}>
            <Plus size={16} />
            Create deployment
          </button>
        }
      />
      <Panel title="All deployments">
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault();
            setMatch(lookup.trim());
          }}
        >
          <label>
            Exact deployment name or slug
            <input
              type="search"
              maxLength={255}
              value={lookup}
              onChange={(e) => setLookup(e.target.value)}
            />
          </label>
          <button type="submit">Find deployment</button>
          {match && (
            <button
              type="button"
              onClick={() => {
                setMatch('');
                setLookup('');
              }}
            >
              Show all
            </button>
          )}
        </form>
        <State q={d}>
          {(rows) =>
            rows.length ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>GPU type</th>
                      <th>Status</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((d) => (
                      <tr key={d.id}>
                        <td>
                          <Link className="link" href={'/deployments/' + d.id}>
                            {d.name}
                          </Link>
                        </td>
                        <td>{d.gpuType.toUpperCase()}</td>
                        <td>
                          <Badge value={d.status} />
                        </td>
                        <td>{date(d.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : match ? (
              <Empty>No deployment matches “{match}”.</Empty>
            ) : (
              <Empty>
                <Link className="link" href="/deployments?create=1">
                  Deploy your first container
                </Link>{' '}
                to run jobs in this workspace.
              </Empty>
            )
          }
        </State>
      </Panel>
      {create && <Editor close={() => set(false)} />}
    </>
  );
}
export function DeploymentDetail() {
  const id = String(useRouter().query.id || ''),
    d = useApi<Deployment>('/deployments/' + id),
    jobs = useApi<Page<Job>>('/jobs?order=recent&limit=10&deploymentId=' + id, 5000),
    nav = useRouter().push,
    act = useAction();
  const [params, updateParams] = useSearchParams();
  const [manualMode, setMode] = useState(''),
    [input, write] = useState('{}');
  const mode =
    manualMode || (params.get('run') === '1' && d.data?.status === 'active' ? 'run' : '');
  const set = (value: string) => {
    setMode(value);
    if (params.has('run')) updateParams({}, { replace: true });
  };
  const account = useRunAccount(mode === 'run');
  const settings = useRunSettings(account.bound, account.provider);
  return (
    <>
      <Link className="back" href="/deployments">
        <ArrowLeft size={14} />
        Deployments
      </Link>
      <State q={d}>
        {(v) => (
          <>
            <Head
              title={v.name}
              sub={v.containerImage}
              actions={
                <>
                  <Badge value={v.status} />
                  <button onClick={() => set('edit')}>Edit</button>
                  <button
                    disabled={act.isPending}
                    onClick={() =>
                      act.mutate(async () => {
                        await request('/deployments/' + id, 'PATCH', {
                          status: v.status === 'active' ? 'paused' : 'active',
                        });
                      })
                    }
                  >
                    {v.status === 'active' ? 'Pause' : 'Resume'}
                  </button>
                  <button onClick={() => set('delete')}>Delete</button>
                  <button
                    className="primary"
                    disabled={v.status !== 'active'}
                    onClick={() => {
                      account.select('');
                      settings.reset('auto');
                      set('run');
                    }}
                  >
                    Run job
                  </button>
                </>
              }
            />
            {act.error && <p className="error">{act.error.message}</p>}
            <Panel title="Configuration">
              <dl className="details">
                {Object.entries({
                  GPU: v.gpuType,
                  'GPU count': v.gpuCount,
                  Timeout: v.timeoutSeconds + 's',
                  'Min / max workers': v.minWorkers + ' / ' + v.maxWorkers,
                  'Min VRAM': v.minVramGb ? v.minVramGb + ' GB' : 'Automatic',
                  Created: date(v.createdAt),
                }).map(([k, w]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{w}</dd>
                  </div>
                ))}
              </dl>
            </Panel>
            <Panel title="Recent jobs">
              <State q={jobs}>{(r) => <JobsTable jobs={r.data} deps={[v]} />}</State>
            </Panel>
            {mode === 'edit' && <Editor deployment={v} close={() => set('')} />}
            <Modal
              title={mode === 'run' ? 'Run a job' : 'Delete deployment?'}
              open={mode === 'run' || mode === 'delete'}
              close={() => set('')}
            >
              {mode === 'run' ? (
                <label>
                  Job input (JSON)
                  <textarea rows={5} value={input} onChange={(e) => write(e.target.value)} />
                </label>
              ) : (
                <p>This deployment will stop accepting new jobs.</p>
              )}
              {mode === 'run' && (
                <>
                  {account.field}
                  <RunPreview
                    id={id}
                    input={input}
                    settings={settings}
                    bound={account.bound}
                    connectionId={account.estimateConnection}
                  />
                </>
              )}
              <button
                className="primary"
                disabled={act.isPending || (mode === 'run' && (!account.valid || !settings.valid))}
                onClick={() =>
                  act.mutate(async () => {
                    if (mode === 'delete') {
                      await request('/deployments/' + id, 'DELETE');
                      nav('/deployments');
                    } else {
                      const j = await submitJob('deployment-' + id, {
                        deploymentId: id,
                        input: JSON.parse(input),
                        options: settings.options,
                        ...settings.submitFields,
                        ...account.options(),
                      });
                      nav('/jobs/' + j.id);
                    }
                    set('');
                  })
                }
              >
                {mode === 'run' ? 'Submit job' : 'Delete deployment'}
              </button>
              {act.error && <p className="error">{act.error.message}</p>}
            </Modal>
          </>
        )}
      </State>
    </>
  );
}
