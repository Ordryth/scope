import { useId, useState } from 'react';
import Link from 'next/link';

import {
  AreaChart,
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Clock3,
  Coins,
  Download,
  Layers3,
  Plug,
  Search,
  Terminal,
} from 'lucide-react';
import {
  agoDay,
  day,
  monthStart,
  dollars,
  useApi,
  useDeployments,
  csv,
  labels,
  hostedSession,
  type Summary,
  type Analytics,
  type Job,
  type Page,
  type Identity,
} from '../lib/api';
import { Head, State, Panel, JobsTable, Empty } from '../components/ui';
import styles from '../styles/home.module.css';
const palette = [
  '#208463',
  '#6caeb8',
  '#a289c7',
  '#dca852',
  '#5482bd',
  '#a0ad81',
  '#df8a80',
  '#697581',
];
function Metric({
  title,
  value,
  detail,
  icon: Icon = Activity,
}: {
  title: string;
  value: string;
  detail: string;
  icon?: typeof Activity;
}) {
  return (
    <div className="metric">
      <header>
        <span>{title}</span>
        <Icon size={17} />
      </header>
      <strong>{value}</strong>
      <small>{detail}</small>
    </div>
  );
}
function series(a: Analytics, start: string, end: string) {
  const costs = new Map(a.costs.map((v) => [v.day, v.cost])),
    counts = new Map(a.daily.map((v) => [v.day, v.jobs]));
  const result = [];
  for (let t = Date.parse(start); t <= Date.parse(end); t += 86400000) {
    const k = day(new Date(t));
    result.push({ day: k.slice(5), jobs: counts.get(k) || 0, cost: costs.get(k) || 0 });
  }
  return result;
}
function Trend({ data, metric }: { data: ReturnType<typeof series>; metric: 'jobs' | 'cost' }) {
  const id = useId().replaceAll(':', ''),
    cost = metric === 'cost';
  return (
    <div className="chart">
      <ResponsiveContainer width="100%" height="100%">
        {cost ? (
          <AreaChart data={data} margin={{ left: -16, right: 12, top: 10 }}>
            <defs>
              <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.4} />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid vertical={false} strokeDasharray="3 4" />
            <XAxis dataKey="day" />
            <YAxis tickFormatter={(v) => '$' + v} />
            <Tooltip formatter={(v) => dollars(Number(v))} />
            <Area
              name="Cost"
              dataKey="cost"
              type="monotone"
              stroke="var(--accent)"
              strokeWidth={2.5}
              fill={'url(#' + id + ')'}
            />
          </AreaChart>
        ) : (
          <BarChart data={data} margin={{ left: -16, right: 12, top: 10 }}>
            <CartesianGrid vertical={false} strokeDasharray="3 4" />
            <XAxis dataKey="day" />
            <YAxis allowDecimals={false} />
            <Tooltip />
            <Bar
              name="Jobs"
              dataKey="jobs"
              fill="var(--accent)"
              radius={[4, 4, 0, 0]}
              maxBarSize={30}
            />
          </BarChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}
function Breakdown({ rows }: { rows: { name: string; cost: number }[] }) {
  if (!rows.some((r) => r.cost > 0)) return <Empty>No metered cost in this period.</Empty>;
  return (
    <div className="pie">
      <ResponsiveContainer width="45%" height={150}>
        <PieChart>
          <Pie
            data={rows}
            dataKey="cost"
            nameKey="name"
            innerRadius={38}
            outerRadius={61}
            paddingAngle={2}
          >
            {rows.map((v, i) => (
              <Cell key={v.name} fill={palette[i % palette.length]} />
            ))}
          </Pie>
          <Tooltip formatter={(v) => dollars(Number(v))} />
        </PieChart>
      </ResponsiveContainer>
      <dl>
        {rows.map((v, i) => (
          <div key={v.name}>
            <dt>
              <i style={{ background: palette[i % palette.length] }} />
              {labels[v.name] || v.name.toUpperCase()}
            </dt>
            <dd>{dollars(v.cost)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
export function Overview({ me }: { me?: Identity }) {
  const [metric, setMetric] = useState<'jobs' | 'cost'>('jobs');
  const role = me?.user?.role;
  const admin = role !== 'member' && role !== 'viewer';
  const today = day(),
    week = agoDay(6),
    month = monthStart();
  const a = useApi<Analytics>(
    '/usage/analytics?start=' + [week, month].sort()[0] + '&end=' + today,
    30000, admin,
  );
  const u = useApi<Summary>('/usage?start=' + month + '&end=' + today, 30000, admin),
    j = useApi<Page<Job>>('/jobs?order=recent&limit=10', 2000),
    d = useDeployments();
  const actions = [
    { label: 'Compare GPU prices', detail: 'Find a GPU by model, provider, and price.', Icon: Search, href: hostedSession ? '/marketplace' : '/gpus' },
    ...(hostedSession && role !== 'viewer' ? [{ label: 'Launch a session', detail: 'Choose a GPU and connect with SSH, Desktop, or JupyterLab.', Icon: Terminal, href: '/start' }] :
      [{ label: 'View jobs', detail: 'Check progress, logs, and results.', Icon: Activity, href: '/jobs' }]),
    ...(hostedSession && admin ? [{ label: 'Connect a provider', detail: 'Add a cloud account to your workspace.', Icon: Plug, href: '/connect' }] :
      hostedSession ? [{ label: 'Your workspace', detail: 'Switch workspaces or view your spending.', Icon: Layers3, href: '/team' }] :
      [{ label: 'Run your first job', detail: 'Choose a connection and try an example workload.', Icon: Terminal, href: '/setup/first-job' }]),
  ];
  return (
    <>
      <Head
        title="Overview"
        sub={me?.org.name ?? 'Your workspace'}
      />
      <section className={styles.quickActions} aria-label="Common actions">
        {actions.map(({ label, detail, Icon, href }) => (
          <Link key={href} href={href} className={styles.action}>
            <Icon className={styles.actionIcon} size={20} strokeWidth={1.7} aria-hidden="true" />
            <h2>{label}</h2>
            <p>{detail}</p>
            <ArrowRight className={styles.actionArrow} size={16} aria-hidden="true" />
          </Link>
        ))}
      </section>
      {admin && <State q={a}>
        {(a) => {
          const count = (from: string) =>
            a.daily.filter((r) => r.day >= from).reduce((s, x) => s + x.jobs, 0);
          return (
            <>
              <div className="metrics">
                <Metric
                  title="Jobs today"
                  value={String(count(today))}
                  detail={count(week) + ' in the last 7 days'}
                />
                <Metric
                  title="Jobs this month"
                  value={String(count(month))}
                  detail="Submitted this month"
                  icon={Layers3}
                />
                <Metric
                  title="GPU time"
                  value={u.data ? (u.data.summary.totalGpuSeconds / 3600).toFixed(2) + ' h' : '—'}
                  detail="Metered this month"
                  icon={Clock3}
                />
                <Metric
                  title="Estimated cloud cost"
                  value={dollars(u.data?.summary.totalCloudCostUsd)}
                  detail="USD this month"
                  icon={Coins}
                />
              </div>
              <Panel
                title="Last 7 days"
                action={
                  <div className="switcher" aria-label="Chart metric">
                    {(['jobs', 'cost'] as const).map((value) => (
                      <button
                        key={value}
                        aria-pressed={metric === value}
                        onClick={() => setMetric(value)}
                      >
                        {value === 'jobs' ? 'Jobs' : 'Cost'}
                      </button>
                    ))}
                  </div>
                }
              >
                <Trend data={series(a, week, today)} metric={metric} />
              </Panel>
            </>
          );
        }}
      </State>}
      {u.isError && <State q={u}>{() => null}</State>}
      <Panel
        title="Recent jobs"
        action={
          <Link className="link" href="/jobs">
            All jobs <ArrowUpRight size={14} />
          </Link>
        }
      >
        <State q={j}>{(v) => <JobsTable jobs={v.data} deps={d.data} />}</State>
      </Panel>
    </>
  );
}
export function Usage() {
  const spot = useApi<{
    windowDays: number;
    jobs: number;
    successRate: number | null;
    averageInterruptions: number | null;
    averageSavingsPercent: number | null;
  }>('/usage/spot');
  const [start, setStart] = useState(monthStart),
    [end, setEnd] = useState(day());
  const valid =
    !!start && !!end && start <= end && Date.parse(end) - Date.parse(start) <= 366 * 86400000;
  const range = '?start=' + start + '&end=' + end;
  const u = useApi<Summary>('/usage' + range, undefined, valid),
    a = useApi<Analytics>('/usage/analytics' + range, undefined, valid);
  return (
    <>
      <Head
        title="Usage & costs"
        sub="SCOPE is free. Track GPU usage and estimated compute costs for your connected cloud accounts."
        actions={
          <button
            disabled={!valid || !a.data}
            onClick={() =>
              csv([
                ['Deployment', 'Jobs', 'GPU seconds', 'Cost USD'],
                ...a.data!.deployments.map((d) => [d.name, d.jobs, d.seconds, d.cost]),
              ])
            }
          >
            <Download size={15} />
            Export CSV
          </button>
        }
      />
      <div className="filters">
        <label>
          From <input type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          Through <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <span>UTC</span>
      </div>
      {!valid ? (
        <p className="notice">Choose a date range of up to one year.</p>
      ) : (
        <>
          <State q={u}>
            {(v) => (
              <div className="metrics three">
                <Metric
                  title="Metered jobs"
                  value={String(v.summary.totalJobs)}
                  detail="Distinct jobs"
                />
                <Metric
                  title="GPU hours"
                  value={(v.summary.totalGpuSeconds / 3600).toFixed(2)}
                  detail="Across all GPUs"
                  icon={Clock3}
                />
                <Metric
                  title="Estimated cloud cost"
                  value={dollars(v.summary.totalCloudCostUsd)}
                  detail="USD for the selected period"
                  icon={Coins}
                />
              </div>
            )}
          </State>
          <Panel title="Metered cost breakdown">
            <State q={u}>
              {(v) => (
                <dl className="details">
                  <div>
                    <dt>Cloud cost</dt>
                    <dd>{dollars(v.summary.totalCloudCostUsd)}</dd>
                  </div>
                  {Number(v.summary.totalScopeFeeUsd) > 0 && <div>
                    <dt>Historical SCOPE fees</dt>
                    <dd>{dollars(v.summary.totalScopeFeeUsd)}</dd>
                  </div>}
                  <div>
                    <dt>Completed jobs</dt>
                    <dd>{v.summary.completedJobs}</dd>
                  </div>
                  <div>
                    <dt>Failed jobs</dt>
                    <dd>{v.summary.failedJobs}</dd>
                  </div>
                </dl>
              )}
            </State>
          </Panel>
          <Panel title="Usage by GPU">
            <State q={u}>
              {(v) =>
                v.byGpuType.length ? (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>GPU type</th>
                          <th>Jobs</th>
                          <th>GPU seconds</th>
                          <th>Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {v.byGpuType.map((row) => (
                          <tr key={row.gpuType}>
                            <td>{row.gpuType.toUpperCase()}</td>
                            <td>{row.jobs}</td>
                            <td>{row.gpuSeconds}</td>
                            <td>{dollars(row.costUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty>No metered GPU usage in this period.</Empty>
                )
              }
            </State>
          </Panel>
          <Panel title="Spot reliability and savings">
            <State q={spot}>
              {(v) =>
                v.jobs ? (
                  <dl className="details">
                    <div>
                      <dt>Measured jobs in the last {v.windowDays} days</dt>
                      <dd>{v.jobs}</dd>
                    </div>
                    <div>
                      <dt>Completion rate</dt>
                      <dd>{v.successRate == null ? 'Unavailable' : v.successRate + '%'}</dd>
                    </div>
                    <div>
                      <dt>Average interruptions per job</dt>
                      <dd>{v.averageInterruptions?.toFixed(2) ?? 'Unavailable'}</dd>
                    </div>
                    <div>
                      <dt>Average savings vs on-demand</dt>
                      <dd>
                        {v.averageSavingsPercent == null
                          ? 'Unavailable'
                          : v.averageSavingsPercent.toFixed(1) + '%'}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <Empty>No measured spot jobs in the last {v.windowDays} days.</Empty>
                )
              }
            </State>
          </Panel>
          <State q={a}>
            {(v) => (
              <>
                <Panel title="Daily cost">
                  <Trend data={series(v, start, end)} metric="cost" />
                </Panel>
                <Panel title="Cost by provider">
                  <Breakdown rows={v.providers} />
                </Panel>
                <Panel title="Deployment breakdown">
                  {v.deployments.length ? (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>Deployment</th>
                            <th>Jobs</th>
                            <th>GPU hours</th>
                            <th>Total cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {v.deployments.map((r) => (
                            <tr key={r.id}>
                              <td>{r.name}</td>
                              <td>{r.jobs}</td>
                              <td>{(r.seconds / 3600).toFixed(3)}</td>
                              <td>{dollars(r.cost)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <Empty>No metered deployments in this period.</Empty>
                  )}
                </Panel>
              </>
            )}
          </State>
        </>
      )}
    </>
  );
}
