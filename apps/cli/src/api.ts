import { authFor, originFor, readConfig } from './config.js';

export interface Deployment {
  id: string;
  name: string;
  slug: string;
  gpuType: string;
  status: string;
  containerImage: string;
}
export interface Job {
  execution?: { provider:string; region:string; instanceType:string; gpu:string };
  id: string;
  status: string;
  gpuTypeUsed: string | null;
  createdAt: string;
  cost: { totalCostUsd: string; saved?:string|null; onDemandWouldBe?:number|null } | null;
  error: string | null;
  output: unknown;
  outputUrl: string | null;
}
export interface Identity {
  org: { id: string; name: string };
  user: { email: string; role: string } | null;
  key: string;
  ecrRepository: string | null;
}
interface Page<T> {
  data: T[];
  pageInfo: { hasMore: boolean; endCursor: string | null };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export class Api {
  constructor(
    readonly origin: string,
    private readonly key?: string,
    private readonly send: typeof fetch = fetch,
  ) {}
  async request<T>(path: string, method = 'GET', body?: unknown, requestId?: string): Promise<T> {
    let response;
    try {
      response = await this.send(this.origin + '/v1' + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        headers: {
          ...(requestId ? { 'Idempotency-Key': requestId } : {}),
          ...(this.key ? { authorization: 'Bearer ' + this.key } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new Error('Cannot reach ' + this.origin + '. Check the API server and scope config get apiUrl.');
    }
    if (!response.ok) {
      const error = (await response.json().catch(() => undefined)) as
        | {
            error?: {
              message?: string;
              details?: { issues?: { path: (string | number)[]; message: string }[] };
            };
          }
        | undefined;
      const issues = error?.error?.details?.issues;
      const detail =
        Array.isArray(issues) && issues.length
          ? issues.map((i) => [i.path?.join('.'), i.message].filter(Boolean).join(' ')).join('; ')
          : error?.error?.message || response.statusText;
      throw new ApiError(
        response.status,
        detail + (response.status === 401 ? '. Run scope login for this API.' : ''),
      );
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T);
  }
  me() {
    return this.request<Identity>('/me');
  }
  job(id: string) {
    return this.request<Job>('/jobs/' + encodeURIComponent(id));
  }
  localOutput(id: string) {
    return this.send(this.origin + '/v1/jobs/' + encodeURIComponent(id) + '/output', {
      redirect:'error',signal:AbortSignal.timeout(300000),
      headers:this.key ? {authorization:'Bearer ' + this.key} : {},
    });
  }
  async *deployments(match?: string) {
    let cursor = '';
    for (;;) {
      const query = new URLSearchParams({ limit: '100' });
      if (cursor) query.set('after', cursor);
      if (match) query.set('match', match);
      const page = await this.request<Page<Deployment>>('/deployments?' + query);
      yield* page.data;
      if (!page.pageInfo.hasMore) return;
      if (!page.pageInfo.endCursor || page.pageInfo.endCursor === cursor)
        throw new Error('Invalid API pagination cursor');
      cursor = page.pageInfo.endCursor;
    }
  }
  async find(name: string) {
    for await (const dep of this.deployments(name))
      if (dep.name === name || dep.slug === name || dep.id === name) return dep;
  }
  async resolve(name: string) {
    if (/^dep_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name)) {
      return this.request<Deployment>('/deployments/' + name);
    }
    const dep = await this.find(name);
    if (!dep) throw new Error('Unknown deployment "' + name + '". Run scope deployments list.');
    return dep;
  }
}
export async function client(requireAuth = true) {
  const config = await readConfig();
  const origin = originFor(config);
  const key = authFor(config, origin);
  if (requireAuth && !key) throw new Error('Run scope login to authenticate with ' + origin);
  return new Api(origin, key);
}
