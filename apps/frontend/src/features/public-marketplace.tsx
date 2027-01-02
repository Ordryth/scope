import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';

import {
  ArrowLeft,
  ArrowUpRight,
  Cpu,
  RefreshCw,
  ChevronDown,
  Columns3,
  Activity,
  Search,
} from 'lucide-react';
import {
  date,
  dollars,
  labels,
  providers,
  useApi,
  usePricing,
  useHardware,
  type GpuCatalog,
  type GpuDetail,
  type Offer,
} from '../lib/api';
import { Empty, Head, Panel, State } from '../components/ui';
const provider = (p: string) => (
  <span className={'provider ' + p}>
    <i />
    {labels[p] || p}
  </span>
);
function Rates({ rows }: { rows: Offer[] }) {
  return rows.length ? (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {[
              'GPU',
              'Provider',
              'Region',
              'Instance',
              'VRAM',
              'On-demand / h',
              'Spot / h',
              'On-demand inventory',
              'Spot inventory',
              'Operator pool',
              'Updated',
            ].map((v) => (
              <th key={v}>{v}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={[r.provider, r.region, r.instanceType, r.type].join('/')}>
              <td className="gpu-name">{r.type.toUpperCase()}</td>
              <td>{provider(r.provider)}</td>
              <td>{r.region}</td>
              <td className="mono">{r.instanceType}</td>
              <td>{r.vram} GB</td>
              <td>{dollars(r.price)}</td>
              <td>{dollars(r.spotPrice)}</td>
              <td>{r.stale ? 'Stale quote' : r.availability}</td>
              <td>{r.stale ? 'Stale quote' : r.spotAvailability}</td>
              <td>{r.configured ? 'Configured' : 'Compare prices only'}</td>
              <td><time dateTime={r.updatedAt}>{r.updatedAt.slice(0, 16).replace('T', ' ')} UTC</time></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <Empty>No provider quotes match these filters.</Empty>
  );
}
function refresh(q: ReturnType<typeof usePricing>) {
  return (
    <button disabled={q.isFetching} onClick={() => q.refetch()}>
      <RefreshCw size={14} className={q.isFetching ? 'spin' : ''} />
      {q.isFetching ? 'Refreshing…' : 'Refresh prices'}
    </button>
  );
}
function normalizeGpuName(name: string) {
  return name.toLowerCase().replace(/[\s_-]+/g, '');
}

export function PublicMarketplace({ initialCatalog, initialDetail, fetchedAt }: { initialCatalog?: GpuCatalog; initialDetail?: GpuDetail; fetchedAt?: number }) {
  const [view, setView] = useState<'prices' | 'hardware' | 'status'>('prices');
  const router = useRouter();
  const id = router.query.id as string | undefined;
  const query = typeof router.query.q === 'string' ? router.query.q.slice(0, 100) : '';
  const pricesVisible = !id && view === 'prices';
  const hardware = useHardware(!id && view === 'hardware');
  const q = usePricing(pricesVisible);
  const detail = useApi<GpuDetail>('/gpus/' + encodeURIComponent(id || ''), 120000, !!id, initialDetail, fetchedAt);
  const feeds = useApi<{
    providers: { provider: string; status: string; executionConfigured: boolean; gpus: string[] }[];
  }>('/providers', 120000, !id && view === 'status');
  const [search, setSearch] = useState(query),
    [cloud, setCloud] = useState(''),
    [vram, setVram] = useState(''),
    [max, setMax] = useState(''),
    [mode, setMode] = useState<'price' | 'spotPrice'>('price');
  useEffect(() => setSearch(query), [query]);
  const term = normalizeGpuName(search);
  const filters = new URLSearchParams();
  if (cloud) filters.set('provider', cloud);
  // Catalog capacities are whole GB. 7.5 GB and an 8 GB minimum match the same cards.
  if (vram) filters.set('vram', String(Math.ceil(Number(vram))));
  if (max) filters.set('maxPrice', max);
  const catalog = useApi<GpuCatalog>('/gpus' + (filters.size ? '?' + filters : ''), 120000, pricesVisible, filters.size ? undefined : initialCatalog, fetchedAt);
  if (id)
    return (
      <>
        <Link className="back" href="/gpus">
          <ArrowLeft size={14} />
          GPU marketplace
        </Link>
        <Head
          title={id.toUpperCase()}
          sub={detail.data?.vram ? `${detail.data.vram} GB of GPU memory. Compare regional quotes in US dollars per GPU-hour.` : 'Compare regional quotes in US dollars per GPU-hour.'}
          actions={
            <button onClick={() => detail.refetch()} disabled={detail.isFetching}>
              Refresh prices
            </button>
          }
        />
        <Panel title="Provider comparison">
          <State q={detail}>
            {(gpu) => (
              <>
                <h3>{gpu.name}</h3>
                <Rates rows={gpu.providers} />
                {gpu.listings.map((p) => (
                  <p key={p.provider}>
                    <a className="link" href={p.source} target="_blank" rel="noreferrer">
                      {labels[p.provider]} specifications
                    </a>
                  </p>
                ))}
              </>
            )}
          </State>
        </Panel>
      </>
    );
  const visibleQueries = view === 'hardware' ? [hardware] : view === 'status' ? [feeds] : [q, catalog];
  const refreshing = visibleQueries.some(query => query.isFetching);
  return (
    <div className="market-page">
      <header className="market-intro">
        <div>
          <h1>GPU marketplace</h1>
          <p>Compare GPU memory, spot prices, and on-demand rates across AWS, Google Cloud, Azure, CoreWeave, and Lambda.</p>
        </div>
        <button
          disabled={refreshing}
          onClick={() => {
            for (const query of visibleQueries) void query.refetch();
          }}
        >
          <RefreshCw size={15} className={refreshing ? 'spin' : ''} /> Refresh prices
        </button>
      </header>
      <div className="market-views" role="group" aria-label="Marketplace view">
        <button aria-pressed={view === 'prices'} onClick={() => setView('prices')}>
          <Columns3 size={15} /> Prices
        </button>
        <button aria-pressed={view === 'hardware'} onClick={() => setView('hardware')}>
          <Cpu size={15} /> Hardware
        </button>
        <button aria-pressed={view === 'status'} onClick={() => setView('status')}>
          <Activity size={15} /> Provider status
        </button>
      </div>
      {view !== 'status' && (
        <div className="market-filters" role="group" aria-label="GPU filters">
          <label className="market-query">
            GPU model
            <span className="market-search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search GPUs"
                placeholder="Search GPUs"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </span>
          </label>
          <label>
            Provider
            <select value={cloud} onChange={(e) => setCloud(e.target.value)}>
              <option value="">All providers</option>
              {providers.map((p) => (
                <option key={p} value={p}>
                  {labels[p]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Min VRAM (GB)
            <input
              type="number"
              min="0"
              step="any"
              placeholder="Any"
              value={vram}
              onChange={(e) => setVram(e.target.valueAsNumber < 0 ? '0' : e.target.value)}
            />
          </label>
          {view === 'prices' && (
            <>
              <label>
                Max USD / hour
                <input
                  type="number"
                  min="0"
                  step=".01"
                  placeholder="Any"
                  value={max}
                  onChange={(e) => setMax(e.target.valueAsNumber < 0 ? '0' : e.target.value)}
                />
              </label>
              <label>
                Purchase model
                <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                  <option value="price">On-demand</option>
                  <option value="spotPrice">Spot</option>
                </select>
              </label>
            </>
          )}
        </div>
      )}
      {view === 'status' && (
        <Panel title="Provider status">
          <State q={feeds}>
            {(data) => (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Price feed</th>
                      <th>Quoted GPU types</th>
                      <th>Operator pool</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.providers.map((p) => (
                      <tr key={p.provider}>
                        <td>{provider(p.provider)}</td>
                        <td>{p.status}</td>
                        <td>{p.gpus.length}</td>
                        <td>{p.executionConfigured ? 'Configured' : 'Not configured'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </State>
          <Link className="market-source" href="/settings/cloud-connections">
            Manage cloud connections <ArrowUpRight size={14} />
          </Link>
        </Panel>
      )}
      {view === 'hardware' && (
        <Panel title="GPU hardware by provider">
          <p className="market-hardware-note">
            Select a provider to explore its GPU models and memory. Availability varies by region.
          </p>
          <State q={hardware}>
            {(data) => {
              const groups = data.providers
                .filter((group) => !cloud || cloud === group.provider)
                .map((group) => ({
                  ...group,
                  models: group.models.filter(
                    (row) =>
                      (!vram || (row.vram ?? 0) >= +vram) &&
                      normalizeGpuName([row.type, row.model, row.series].join(' ')).includes(term),
                  ),
                }))
                .filter((group) => group.models.length);
              return groups.length ? (
                groups.map((group) => (
                  <details
                    className="hardware-group"
                    key={group.provider + (cloud || '')}
                    open={!!cloud || !!vram || !!search.trim()}
                  >
                    <summary>
                      <span className="hardware-provider">
                        {provider(group.provider)}
                        <small>{[...new Set(group.models.map((model) => model.model))].slice(0, 4).join(' · ')}</small>
                      </span>
                      <span className="hardware-count">{group.models.length} configurations</span>
                      <ChevronDown size={16} />
                    </summary>
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>GPU</th>
                            <th>Series or configuration</th>
                            <th>GPU memory</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.models.map((row) => (
                            <tr key={[row.type, row.vram, row.series].join('/')}>
                              <td>
                                <Link
                                  className="link"
                                  href={'/gpus/' + encodeURIComponent(row.type)}
                                >
                                  {row.model}
                                </Link>
                              </td>
                              <td>{row.series}</td>
                              <td>{row.vram === null ? 'Varies' : row.vram + ' ' + row.unit}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <a
                      className="market-source"
                      href={group.source}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {labels[group.provider]} specifications <ArrowUpRight size={14} />
                    </a>
                  </details>
                ))
              ) : (
                <Empty>No published hardware matches these filters.</Empty>
              );
            }}
          </State>
        </Panel>
      )}
      {view === 'prices' && (
        <State q={catalog}>
          {({ gpus }) => {
            const all = q.data?.offers ?? [];
            const models = gpus
              .filter(
                (g) =>
                  normalizeGpuName(g.type + ' ' + g.name).includes(term) &&
                  (!max || (mode === 'price' ? g.bestPrice : g.bestSpotPrice) !== null),
              )
              .sort((a, b) => {
                const field = mode === 'price' ? 'bestPrice' : 'bestSpotPrice';
                return Number(!!b[field]) - Number(!!a[field]) || a.type.localeCompare(b.type);
              });
            const rows = all.filter(
              (r) =>
                (!vram || r.vram >= +vram) && (!max || (r[mode] !== null && r[mode]! <= +max)),
            );
            const latest = all
              .map((r) => r.updatedAt)
              .sort()
              .at(-1);
            return (
              <>
                <Panel
                  title="GPU comparison"
                  action={<small>{models.length} models · USD / GPU-hour</small>}
                >
                  {models.length ? (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>GPU type</th>
                            <th>VRAM</th>
                            <th>Lowest regional quote</th>
                            {(!cloud ? providers : []).map((p) => (
                              <th key={p}>{provider(p)}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {models.map((model) => {
                            const t = model.type;
                            const best =
                              mode === 'price' ? model.bestPrice : model.bestSpotPrice;
                            const group = rows.filter((r) => r.type === t);
                            const vals = (!cloud ? providers : []).map((p) =>
                              Math.min(
                                ...group
                                  .filter(
                                    (r) =>
                                      r.provider === p &&
                                      !r.stale &&
                                      r[mode] != null &&
                                      (mode === 'price'
                                        ? r.availability
                                        : r.spotAvailability) !== 'unavailable',
                                  )
                                  .map((r) => r[mode]!),
                              ),
                            );
                            return (
                              <tr key={t}>
                                <td>
                                  <Link className="gpu-name link" href={'/gpus/' + t}>
                                    <Cpu size={16} />
                                    {t.toUpperCase()}
                                    <ArrowUpRight size={12} />
                                  </Link>
                                </td>
                                <td>{model.vram == null ? 'Varies' : model.vram + ' GB'}</td>
                                <td>
                                  {best ? (
                                    <span className="market-quote">
                                      <strong>{dollars(best.price)}</strong>
                                      <small>
                                        {labels[best.provider] || best.provider} · {best.region}
                                      </small>
                                    </span>
                                  ) : model.purchaseNote ? (
                                    <a className="link" href={model.purchaseNote.source} target="_blank" rel="noreferrer">
                                      {model.purchaseNote.text} <ArrowUpRight size={12} />
                                    </a>
                                  ) : (mode === 'price' ? model.bestSpotPrice : model.bestPrice) ? (
                                    <button onClick={() => setMode(mode === 'price' ? 'spotPrice' : 'price')}>
                                      {mode === 'price' ? 'View Spot quote' : 'View on-demand quote'}
                                    </button>
                                  ) : (
                                    <span className="market-unquoted">No current regional quote</span>
                                  )}
                                </td>
                                {vals.map((v, i) => (
                                  <td key={i}>
                                    {Number.isFinite(v) ? (
                                      <span
                                        className={v === Math.min(...vals) ? 'cheapest' : ''}
                                      >
                                        {dollars(v)}
                                      </span>
                                    ) : (
                                      (q.isPending ? '…' : '—')
                                    )}
                                  </td>
                                ))}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <Empty>No matching GPUs. Try another search or adjust the filters.</Empty>
                  )}
                </Panel>
                <p className="footnote">
                  {q.isError ? 'Regional prices could not be loaded. Use Refresh prices to retry.' :
                    latest ? `Lowest current quote per provider. Updated ${date(latest)} · Refreshes every 2 minutes.` :
                    'Regional prices refresh every 2 minutes.'}
                </p>
              </>
            );
          }}
        </State>
      )}
    </div>
  );
}
export function Pricing() {
  const q = usePricing(),
    [gpu, setGpu] = useState(''),
    [duration, setDuration] = useState('60');
  return (
    <>
      <Head
        title="Pricing"
        sub="SCOPE is free. Compare GPU costs in your own cloud account using regional spot and on-demand rates."
        actions={refresh(q)}
      />
      <State q={q}>
        {({ offers: rows, pricing }) => {
          const types = [...new Set(rows.map((r) => r.type))].sort(),
            selected = gpu || types[0];
          return (
            <>
              <Panel title="Cost calculator">
                <div className="filters inset">
                  <label>
                    GPU
                    <select value={selected} onChange={(e) => setGpu(e.target.value)}>
                      {types.map((t) => (
                        <option key={t} value={t}>
                          {t.toUpperCase()}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Duration (seconds)
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={duration}
                      onChange={(e) => setDuration(e.target.value)}
                    />
                  </label>
                </div>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Provider</th>
                        <th>On-demand estimate</th>
                        <th>Spot estimate</th>
                        <th>Spot savings</th>
                      </tr>
                    </thead>
                    <tbody>
                      {providers.map((p) => {
                        const offers = rows.filter(
                          (r) => r.type === selected && r.provider === p && !r.stale,
                        );
                        const best = (field: 'price' | 'spotPrice') =>
                          Math.min(
                            ...offers
                              .filter(
                                (r) =>
                                  (field === 'price' ? r.availability : r.spotAvailability) !==
                                  'unavailable',
                              )
                              .flatMap((r) => r[field] ?? []),
                          );
                        const d = best('price'),
                          s = best('spotPrice'),
                          hours = +duration / 3600;
                        return (
                          <tr key={p}>
                            <td>{provider(p)}</td>
                            <td>{dollars(isFinite(d) && hours > 0 ? d * hours : null)}</td>
                            <td>{dollars(isFinite(s) && hours > 0 ? s * hours : null)}</td>
                            <td>
                              {isFinite(s) && isFinite(d) && d > 0
                                ? ((1 - s / d) * 100).toFixed(1) + '%'
                                : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="footnote inset">
                  Estimates use the lowest current regional rate for one GPU. Your provider may also charge for storage and networking.
                </p>
              </Panel>
              <Panel title="GPU compute rates">
                {pricing?.length ? (
                  <div className="table-scroll">
                    <table>
                      <caption>
                        Estimated provider cost in US dollars per GPU
                      </caption>
                      <thead>
                        <tr>
                          <th>GPU</th>
                          <th>Cloud / second</th>
                          <th>Cloud / hour</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pricing.map((r) => (
                          <tr key={r.gpuType}>
                            <td>{r.displayName}</td>
                            <td>{dollars(r.cloudRatePerSecond)}</td>
                            <td>{dollars(r.cloudRatePerHour)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty>No GPU rates published.</Empty>
                )}
              </Panel>
              <Panel title="Regional price list">
                <Rates rows={rows} />
              </Panel>
            </>
          );
        }}
      </State>
    </>
  );
}
