import { providerLabels, providerNames } from './providers';
import { preferences, tabStorage } from './browser-storage';
import { useQuery, QueryClient } from '@tanstack/react-query';
export const cache = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 1500, refetchOnWindowFocus: false },
    mutations: { retry: false },
  },
});
export const passwordAuth = process.env.NEXT_PUBLIC_AUTH_MODE === 'password';
export const hostedSession = process.env.NEXT_PUBLIC_AUTH_MODE === 'session' || passwordAuth;
const direct =
  !hostedSession && process.env.NODE_ENV === 'production' && process.env.NEXT_PUBLIC_API_URL;
export const base = direct ? new URL(direct).origin + '/v1' : '/v1';
export const tokenStore = typeof window === 'undefined' ? '' : 'compute.console.key:' + new URL(base, window.location.origin).origin;
// Move existing self-hosted logins out of persistent browser storage.
const legacyKey = preferences.getItem(tokenStore);
if (legacyKey && !hostedSession && !tabStorage.getItem(tokenStore))
  tabStorage.setItem(tokenStore, legacyKey);
preferences.removeItem(tokenStore);
if (hostedSession) tabStorage.removeItem(tokenStore);
export const key = () => (hostedSession ? '' : tabStorage.getItem(tokenStore) || '');
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  token = key(),
  signal?: AbortSignal,
  requestId?: string,
): Promise<T> {
  const res = await fetch(base + path, {
    method,
    signal,
    cache: 'no-store',
    redirect: 'error',
    credentials: hostedSession ? 'same-origin' : 'omit',
    headers: {
      ...(hostedSession && method !== 'GET' && cache.getQueryData<Identity>(['/me'])?.org.id && {
        'X-Scope-Workspace': cache.getQueryData<Identity>(['/me'])!.org.id,
      }),
      ...(requestId ? { 'Idempotency-Key': requestId } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    if (res.status === 401 && ((hostedSession && path !== '/me' && path !== '/auth/login') || (token && token === key())))
      window.dispatchEvent(new Event('session-ended'));
    throw new ApiError(
      res.status,
      res.status === 403 && err.error?.message === 'Insufficient API key scope' && path === '/jobs' && method === 'POST'
        ? 'This key needs jobs:write. In Settings, use Connect the CLI to create a job-runner key, or ask your workspace administrator.'
        : err.error?.message || err.message || 'Request failed (' + res.status + ')',
    );
  }
  return res.status === 204 ? (undefined as T) : res.json();
}
// Retain only the request ID and a fingerprint in tab storage if the response is lost.
const pendingSubmissions = new Map<string, string>();
const submitting = new Map<string, Promise<Job>>();
export async function submitJob(action: string, body: object): Promise<Job> {
  const payload = JSON.stringify(body, (_name, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value);
  const bytes = (array: Uint8Array) => Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
  const fingerprint = crypto.subtle
    ? bytes(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))))
    : null;
  // HTTP self-hosts without Web Crypto's digest can still retry within this page.
  const slot = 'scope.submit.' + action + '.' + (fingerprint ?? payload);
  const active = submitting.get(slot);
  if (active) return active;
  const id = pendingSubmissions.get(slot) ?? (fingerprint && tabStorage.getItem(slot))
    ?? bytes(crypto.getRandomValues(new Uint8Array(16)));
  pendingSubmissions.set(slot, id);
  if (fingerprint) tabStorage.setItem(slot, id);
  const submission = request<Job>('/jobs', 'POST', body, key(), undefined, id)
    .then(job => {
      pendingSubmissions.delete(slot);
      if (fingerprint) tabStorage.removeItem(slot);
      return job;
    }).finally(() => submitting.delete(slot));
  submitting.set(slot, submission);
  return submission;
}

export function useApi<T>(path: string, interval?: number, enabled = true, initialData?: T, fetchedAt?: number) {
  return useQuery({
    queryKey: [path],
    queryFn: ({ signal }) => request<T>(path, 'GET', undefined, key(), signal),
    enabled,
    initialData,
    ...(initialData && fetchedAt ? { initialDataUpdatedAt: fetchedAt, staleTime: interval } : {}),
    refetchInterval: interval,
  });
}
export type Identity = {
  ecrRepository?: string | null;
  org: { name: string; id: string };
  user: { email: string; role: string } | null;
  key: string;
};
export type Deployment = {
  id: string;
  name: string;
  slug: string;
  status: string;
  gpuType: string;
  gpuCount: number;
  timeoutSeconds: number;
  containerImage: string;
  createdAt: string;
  envVars: Record<string, string> | null;
  minVramGb: number | null;
  minWorkers: number;
  maxWorkers: number;
};
export type Job = {
  connectionId?: string | null;
  id: string;
  deploymentId: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  queuedAt: string | null;
  providerUsed: string | null;
  gpuTypeUsed: string | null;
  regionUsed: string | null;
  input: unknown;
  output: unknown;
  outputUrl: string | null;
  error: string | null;
  statusReason?: string | null;
  providerUpdatedAt?: string | null;
  providerState?: string | null;
  attempt: number;
  maxAttempts: number;
  priority: number;
  executionMode: string;
  errorCode: string | null;
  execution?: { priceBasis?: 'regional-spot-quote' | 'zonal-spot-history'; spot: boolean; instanceType: string; quotedAt: string } | null;
  cost: {
    totalCostUsd: string;
    cloudCostUsd: string;
    scopeFeeUsd: string;
    gpuSeconds: number;
    saved?: string;
    spotPricePerHour?: number | null;
    onDemandPricePerHour?: number | null;
    onDemandWouldBe?: number | null;
    interruptions?: number;
    resumedFrom?: string | null;
    ratePerSecond: string;
    pricePerHour?: number;
    savings?: { vsAws: number | null; vsBestAlternative: number | null };
  } | null;
  attempts?: Array<{
    attempt: number;
    outcome: string | null;
    region: string;
    provider: string;
    started: string;
    ended: string | null;
    reason: string | null;
    resumedFrom?: string;
  }>;
};
export type Page<T> = { data: T[]; pageInfo: { hasMore: boolean; endCursor: string | null } };
export type Summary = {
  summary: {
    totalJobs: number;
    totalCostUsd: string;
    totalGpuSeconds: number;
    completedJobs: number;
    failedJobs: number;
    totalCloudCostUsd: string;
    totalScopeFeeUsd: string;
  };
  byGpuType: { gpuType: string; jobs: number; gpuSeconds: number; costUsd: string }[];
};
export type Analytics = {
  daily: { day: string; jobs: number }[];
  costs: { day: string; cost: number }[];
  providers: { name: string; cost: number }[];
  deployments: { name: string; id: string; jobs: number; seconds: number; cost: number }[];
};
export type Offer = {
  type: string;
  region: string;
  provider: string;
  vram: number;
  instanceType: string;
  price: number | null;
  spotPrice: number | null;
  availability: string;
  spotAvailability: string;
  updatedAt: string;
  stale: boolean;
  configured: boolean;
};
type BestQuote = { provider: string; region: string; price: number } | null;
export type GpuCatalog = {
  gpus: {
    type: string;
    name: string;
    vram: number | null;
    bestPrice: BestQuote;
    bestSpotPrice: BestQuote;
    purchaseNote?: { text: string; source: string };
  }[];
};
export type GpuDetail = {
  type: string;
  name: string;
  vram: number | null;
  providers: Offer[];
  listings: { provider: string; source: string }[];
};
export const providers: string[] = [...providerNames];
export const labels: Record<string, string> = providerLabels;
export function useDeployments(match = '') {
  return useQuery({
    queryKey: ['deployments-all', match],
    queryFn: async ({ signal }) => {
      const rows: Deployment[] = [];
      let cursor: string | null = null;
      do {
        const page: Page<Deployment> = await request(
          '/deployments?limit=100' +
            (match ? '&match=' + encodeURIComponent(match) : '') +
            (cursor ? '&after=' + encodeURIComponent(cursor) : ''),
          'GET',
          undefined,
          key(),
          signal,
        );
        rows.push(...page.data);
        cursor = page.pageInfo.hasMore ? page.pageInfo.endCursor : null;
      } while (cursor);
      return rows;
    },
  });
}
export function useHardware(enabled = true) {
  return useApi<{
    deploymentTypes: string[];
    googleCloud: { model: string; series: string; vram: number | null }[];
    googleCloudSource: string;
    providers: {
      provider: string;
      source: string;
      models: { model: string; type: string; series: string; vram: number | null; unit: string }[];
    }[];
  }>('/hardware', undefined, enabled);
}
export function usePricing(enabled = true) {
  return useApi<{
    offers: Offer[];
    pricing: {
      gpuType: string;
      displayName: string;
      cloudRatePerHour: string;
      cloudRatePerSecond: string;
    }[];
  }>('/pricing', 120000, enabled);
}
export const terminal = (s: string) => ['failed', 'cancelled', 'completed'].includes(s);
export const dollars = (v: string | number | null | undefined) =>
  v == null
    ? '—'
    : Number(v).toLocaleString('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: Number(v) > 0 && Number(v) < 1 ? 6 : 2,
      });
export const day = (d = new Date()) => d.toISOString().slice(0, 10);
export const agoDay = (n: number) => day(new Date(Date.now() - n * 86400000));
export const monthStart = () => day().slice(0, 8) + '01';
export const date = (t: string | null) =>
  t
    ? new Date(t).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—';
export function saveFile(data: Blob, name: string) {
  const url = URL.createObjectURL(data);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export function csv(rows: (string | number)[][]) {
  const cell = (v: string | number) =>
    '"' +
    String(v)
      .replace(/^[=+@\-\t\r]/, "'$&")
      .replaceAll('"', '""') +
    '"';
  saveFile(
    new Blob([rows.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }),
    'usage.csv',
  );
}
